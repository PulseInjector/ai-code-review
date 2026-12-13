import { resolveModelRouting } from "../model-routing"
import { describe, expect, test } from "bun:test"
import { classifyRequestError, createRequestPolicyPlugin, isRetriableRequestError, modelTransportFetch, MODEL_ADMISSION_MS, type PhaseState } from "./request-policy"
import { emptyRequestLedger, requestFailureClassSchema, REQUEST_LEDGER_CAP, requestLedgerSchema, type RequestLedger, type RequestRecord } from "./contracts"

const route = resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: "https://provider.test/v1", REVIEW_MODEL_ID: "model" } }).discovery

type Hooks = Record<string, (event: never) => void>
const wallTimes: string[] = []

async function policyHarness(options: { phase: PhaseState; now: () => number }) {
  const ledger: RequestLedger = emptyRequestLedger()
  const policy = createRequestPolicyPlugin({ ledger, onChange: () => {}, wallTime: () => { wallTimes.push(`t${wallTimes.length}`); return `2026-11-21T00:00:0${wallTimes.length}.000Z` }, now: options.now })
  const hooks: Hooks = {}
  await policy.plugin.setup({
    session: {
      hook: async (name: string, callback: (event: never) => void) => {
        hooks[name] = callback
        return { dispose: async () => {} }
      },
    },
  } as never)
  for (const sessionId of ["session", "a", "b", "old", "session-0", "session-1", "session-2"]) policy.register({ sessionId, route, phase: options.phase })
  return { policy, ledger, hooks }
}

const discoveryPhase = (deadlineEpochMs: number): PhaseState => ({ phase: "discovery", deadlineEpochMs })
const requestEvent = (kind: RequestRecord["kind"], sessionId = "session") =>
  ({ sessionID: sessionId, kind, request: { url: `https://provider.test/${kind}/${sessionId}` } })
const retryEvent = (error: { type: string; status?: number; retryAfterMs?: number }, sessionId = "session", attempt = 2) =>
  ({ sessionID: sessionId, attempt, error, decision: { retry: false } as { retry: false } | { retry: true; delay: number } })

async function halfOpenProbeHarness() {
  const now = { value: 1_000 }
  const harness = await policyHarness({ phase: discoveryPhase(180_000), now: () => now.value })
  for (const sessionId of ["a", "b", "session"]) {
    const request = requestEvent("primary", sessionId)
    harness.hooks["model.request"]!(request as never)
    harness.hooks["http.request"]!(request as never)
    harness.hooks.retry!(retryEvent({ type: "provider.transport" }, sessionId) as never)
  }
  now.value += 30_000
  const abort = new AbortController()
  const probe = { ...requestEvent("primary", "old"), request: new Request("https://provider.test/probe", { signal: abort.signal }) }
  harness.hooks["model.request"]!(probe as never)
  harness.hooks["http.request"]!(probe as never)
  return { ...harness, now, abort, probe }
}

for (const modelRequest of [false, true]) {
  test(`the shared transport ${modelRequest ? "blocks model" : "allows SDK dependency"} redirects`, async () => {
    const paths: string[] = []
    const headers: Headers[] = []
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      paths.push(new URL(request.url).pathname)
      headers.push(request.headers)
      return paths.length === 1
        ? new Response(null, { status: 307, headers: { location: "/binary" } })
        : new Response("dependency bytes")
    } })
    try {
      const response = await modelTransportFetch(`http://127.0.0.1:${server.port}/download`, {
        ...(modelRequest ? { headers: { "x-ai-review-request-deadline": String(Date.now() + 10_000) } } : {}),
      })
      expect(response.status).toBe(modelRequest ? 307 : 200)
      expect(paths).toEqual(modelRequest ? ["/download"] : ["/download", "/binary"])
      expect(headers.every((value) => !value.has("x-ai-review-request-deadline"))).toBe(true)
    } finally { await server.stop(true) }
  })
}

describe("request admission", () => {
  test("a late request cannot borrow the next session's stage deadline", async () => {
    let now = 0
    const phase = discoveryPhase(30_000)
    const { hooks, ledger, policy } = await policyHarness({ phase, now: () => now })
    hooks["model.request"]!(requestEvent("primary", "old") as never)
    hooks["http.request"]!(requestEvent("primary", "old") as never)
    now = 31_000
    phase.deadlineEpochMs = 90_000
    policy.register({ sessionId: "new", phase, route })
    hooks["model.request"]!(requestEvent("primary", "new") as never)
    hooks["http.request"]!(requestEvent("primary", "new") as never)
    hooks["model.request"]!(requestEvent("primary", "old") as never)
    expect(() => hooks["http.request"]!(requestEvent("primary", "old") as never)).toThrow("phase deadline")
    expect(ledger.records.map(({ sessionId }) => sessionId)).toEqual(["old", "new"])
  })
  test("each retry gets a fresh request deadline bounded by its immutable phase deadline", async () => {
    let now = 0
    const { hooks, ledger } = await policyHarness({ phase: discoveryPhase(90_000), now: () => now })
    hooks["model.request"]!(requestEvent("primary") as never)
    hooks["http.request"]!(requestEvent("primary") as never)
    now = 44_000
    const retry = retryEvent({ type: "provider.transport" })
    hooks["retry"]!(retry as never)
    expect(retry.decision).toEqual({ retry: true, delay: 1_000 })
    now = 46_000
    hooks["model.request"]!(requestEvent("primary") as never)
    hooks["http.request"]!(requestEvent("primary") as never)
    expect(ledger.records.map(({ deadlineEpochMs }) => deadlineEpochMs)).toEqual([60_000, 90_000])
  })
  test("a request is admitted at the 15-second admission boundary and stopped one millisecond after it", async () => {
    const now = { value: 1_000 }
    expect(MODEL_ADMISSION_MS).toBe(15_000)
    const deadline = now.value + 15_000
    const { hooks, ledger, policy } = await policyHarness({ phase: discoveryPhase(deadline), now: () => now.value })
    hooks["http.request"]!(requestEvent("primary") as never)
    expect(ledger.records).toHaveLength(1)
    expect(ledger.records[0]).toMatchObject({ phase: "discovery", sessionId: "session", kind: "primary", attempt: 1, outcome: "started", status: null, finishedAt: null })
    now.value += 1
    expect(() => hooks["http.request"]!(requestEvent("primary") as never)).toThrow("phase deadline")
    expect(ledger.records).toHaveLength(1)
    expect(policy.stopCode("session")).toBe("discovery-timeout")
  })

  test("a retry rechecks send admission after backoff against the session deadline", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger, policy } = await policyHarness({ phase: discoveryPhase(31_000), now: () => now.value })
    const first = requestEvent("primary")
    hooks["model.request"]!(first as never)
    hooks["http.request"]!(first as never)
    const retry = retryEvent({ type: "provider.transport" })
    hooks["retry"]!(retry as never)
    expect(retry.decision).toEqual({ retry: true, delay: 1_000 })
    now.value = 17_000
    hooks["model.request"]!(first as never)
    expect(() => hooks["http.request"]!(first as never)).toThrow("phase deadline")
    expect(ledger.records).toHaveLength(1)
    expect(policy.stopCode("session")).toBe("discovery-timeout")
  })

  test("a stopped request records no ledger entry and never records headers, bodies, or URLs", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger, policy } = await policyHarness({ phase: discoveryPhase(now.value + MODEL_ADMISSION_MS), now: () => now.value })
    hooks["http.request"]!(requestEvent("primary") as never)
    expect(ledger.records).toHaveLength(1)
    const serialized = JSON.stringify(ledger.records)
    expect(serialized).not.toContain("authorization")
    expect(serialized).not.toContain("http://")
    now.value += MODEL_ADMISSION_MS + 1
    expect(() => hooks["http.request"]!(requestEvent("primary") as never)).toThrow()
    expect(ledger.records).toHaveLength(1)
    expect(policy.stopCode("session")).toBe("discovery-timeout")
    expect(() => requestLedgerSchema.parse(ledger)).not.toThrow()
  })
})

describe("response recording", () => {
  test("closes the attempt its own request object identifies, so concurrent kinds never cross", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    const primary = { url: "https://provider.test/primary" }
    const title = { url: "https://provider.test/title" }
    hooks["http.request"]!({ sessionID: "session", kind: "primary", request: primary } as never)
    hooks["http.request"]!({ sessionID: "session", kind: "title", request: title } as never)
    hooks["http.response"]!({ sessionID: "session", request: title, response: { status: 500 } } as never)
    hooks["http.response"]!({ sessionID: "session", request: primary, response: { status: 200 } } as never)
    expect(ledger.records.find((record) => record.kind === "title")).toMatchObject({ status: 500, outcome: "response" })
    expect(ledger.records.find((record) => record.kind === "primary")).toMatchObject({ status: 200, outcome: "response" })
    // A completed response starts the next request of the same kind at attempt one.
    hooks["model.request"]!({ sessionID: "session", kind: "primary" } as never)
    hooks["http.request"]!(requestEvent("primary") as never)
    expect(ledger.records.at(-1)!.attempt).toBe(1)
    hooks["http.response"]!({ sessionID: "session", request: primary, response: { status: 500 } } as never)
  })

  test("a retry decision closes the session's one outstanding record as a transport error", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    hooks["http.request"]!(requestEvent("primary") as never)
    const event = retryEvent({ type: "provider.transport" })
    hooks["retry"]!(event as never)
    expect(event.decision).toEqual({ retry: true, delay: 1_000 })
    expect(ledger.records[0]).toMatchObject({ outcome: "transport-error", failureClass: "transport", finishedAt: expect.any(String) })
  })

  test("a non-retriable open request is closed with a structured failure class", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    hooks["http.request"]!(requestEvent("primary") as never)
    const event = retryEvent({ type: "provider.auth", status: 401 })
    hooks["retry"]!(event as never)
    expect(event.decision).toEqual({ retry: false })
    expect(ledger.records[0]).toMatchObject({ outcome: "unknown", failureClass: "auth", finishedAt: expect.any(String) })
  })
})

test("request errors map to stable classes without inspecting message text", () => {
  type FailureClass = NonNullable<RequestRecord["failureClass"]>
  const cases: Array<[Parameters<typeof classifyRequestError>[0], FailureClass]> = [
    [{ type: "provider.auth", status: 429 }, "auth"],
    [{ type: "provider.quota", status: 429 }, "quota"],
    [{ type: "provider.content-filter" }, "content-filter"],
    [{ type: "provider.invalid-request", status: 500 }, "invalid-request"],
    [{ type: "provider.rate-limit", status: 503 }, "rate-limit"],
    [{ type: "provider.timeout", status: 500 }, "timeout"],
    [{ type: "provider.transport" }, "transport"],
    [{ type: "provider.internal", status: 503 }, "server-error"],
    [{ type: "provider.internal", status: 418 }, "other"],
    [{ type: "provider.internal", status: 401 }, "auth"],
  ]
  for (const [error, expected] of cases) expect(classifyRequestError(error)).toBe(expected)
  expect(requestFailureClassSchema.safeParse("secret-looking auth error").success).toBe(false)
})

describe("retry decisions", () => {
  test("deterministic delays follow the SDK's attempt ordinal and the fourth attempt is refused", async () => {
    const now = { value: 1_000 }
    const { hooks, policy } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    const first = retryEvent({ type: "provider.internal", status: 500 }, "session", 2)
    hooks["retry"]!(first as never)
    expect(first.decision).toEqual({ retry: true, delay: 1_000 })
    const second = retryEvent({ type: "provider.internal", status: 503 }, "session", 3)
    hooks["retry"]!(second as never)
    expect(second.decision).toEqual({ retry: true, delay: 2_000 })
    const third = retryEvent({ type: "provider.rate-limit", status: 429 }, "session", 4)
    hooks["retry"]!(third as never)
    expect(third.decision).toEqual({ retry: false })
    expect(policy.stopCode("session")).toBe("retry-exhausted")
  })

  test("retryAfterMs is a lower bound on the deterministic delay", async () => {
    const now = { value: 1_000 }
    const { hooks } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    const event = retryEvent({ type: "provider.rate-limit", status: 429, retryAfterMs: 5_000 })
    hooks["retry"]!(event as never)
    expect(event.decision).toEqual({ retry: true, delay: 5_000 })
  })

  test("a retry approval reserves its exact delay and the 15-second admission window", async () => {
    for (const { attempt, retryAfterMs, delay } of [{ attempt: 2, retryAfterMs: 0, delay: 1_000 }, { attempt: 3, retryAfterMs: 0, delay: 2_000 }, { attempt: 2, retryAfterMs: 5_000, delay: 5_000 }]) {
      for (const spare of [0, -1]) {
        const now = { value: 1_000 }
        const { hooks, policy } = await policyHarness({ phase: discoveryPhase(now.value + delay + 15_000 + spare), now: () => now.value })
        const event = retryEvent({ type: "provider.transport", retryAfterMs }, "session", attempt)
        hooks["retry"]!(event as never)
        expect(event.decision).toEqual(spare === 0 ? { retry: true, delay } : { retry: false })
        expect(policy.stopCode("session")).toBe(spare === 0 ? null : "discovery-timeout")
      }
    }
  })

  test("expressly non-retriable classes reject before any status is considered", async () => {
    const now = { value: 1_000 }
    const { hooks, policy } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    for (const error of [
      { type: "provider.auth", status: 401 },
      { type: "provider.quota", status: 429 },
      { type: "provider.content-filter" },
      { type: "provider.invalid-output" },
      { type: "provider.invalid-request", status: 400 },
      { type: "provider.unsupported-operation" },
      { type: "unknown", status: 404 },
    ]) {
      const event = retryEvent(error)
      hooks["retry"]!(event as never)
      expect(event.decision).toEqual({ retry: false })
    }
    expect(policy.stopCode("session")).toBeNull()
    expect(isRetriableRequestError({ type: "provider.rate-limit" })).toBe(true)
    expect(isRetriableRequestError({ type: "provider.internal", status: 529 })).toBe(true)
    expect(isRetriableRequestError({ type: "provider.quota", status: 429 })).toBe(false)
    expect(isRetriableRequestError({ type: "unknown", status: 500 })).toBe(true)
  })

  test("a transport failure after primary HTTP 200 retries the primary without touching an open title", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    const primary = requestEvent("primary", "a")
    hooks["model.request"]!(primary as never)
    hooks["http.request"]!(primary as never)
    hooks["http.response"]!({ ...primary, response: { status: 200 } } as never)
    const title = requestEvent("title", "a")
    hooks["model.request"]!(title as never)
    hooks["http.request"]!(title as never)
    hooks["retry"]!(retryEvent({ type: "provider.transport" }, "a", 2) as never)
    expect(ledger.records[0]).toMatchObject({ kind: "primary", status: 200, outcome: "transport-error" })
    expect(ledger.records[1]).toMatchObject({ kind: "title", outcome: "started", finishedAt: null })
    const retry = requestEvent("primary", "a")
    hooks["model.request"]!(retry as never)
    hooks["http.request"]!(retry as never)
    expect(ledger.records.filter(({ kind }) => kind === "primary").map(({ attempt }) => attempt)).toEqual([1, 2])
  })

  test("counters are per session and kind, so one session's retries never spend another's", async () => {
    const now = { value: 1_000 }
    const { hooks } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    for (const attempt of [2, 3]) {
      const event = retryEvent({ type: "provider.transport" }, "a", attempt)
      hooks["retry"]!(event as never)
      expect(event.decision).toEqual({ retry: true, delay: attempt === 2 ? 1_000 : 2_000 })
    }
    const other = retryEvent({ type: "provider.transport" }, "b")
    hooks["retry"]!(other as never)
    expect(other.decision).toEqual({ retry: true, delay: 1_000 })
  })
})

describe("per-call attempt cap", () => {
  test("a fourth wire attempt is stopped even if the SDK tries to send it", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger, policy } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) hooks["retry"]!(retryEvent({ type: "provider.transport" }, "session", attempt) as never)
      hooks["model.request"]!(requestEvent("primary") as never)
      hooks["http.request"]!(requestEvent("primary") as never)
    }
    expect(ledger.records.map((record) => record.attempt)).toEqual([1, 2, 3])
    expect(() => hooks["http.request"]!(requestEvent("primary") as never))
      .toThrow("three attempts")
    expect(ledger.records).toHaveLength(3)
    expect(policy.stopCode("session")).toBe("retry-exhausted")
    expect(policy.causedFailure("session", { type: "provider.auth" })).toBeNull()
    expect(policy.causedFailure("session", { type: "provider.internal", message: "a logical model call cannot exceed three attempts on the wire" })).toBe("retry-exhausted")
  })

  test("a completed response resets the per-call count across steps of one session", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger } = await policyHarness({ phase: discoveryPhase(now.value + 60_000), now: () => now.value })
    for (const step of [1, 2]) {
      const request = { url: `https://provider.test/step-${step}` }
      hooks["model.request"]!({ sessionID: "session", kind: "primary" } as never)
      hooks["http.request"]!({ sessionID: "session", kind: "primary", request } as never)
      hooks["http.response"]!({ sessionID: "session", request, response: { status: 200 } } as never)
    }
    expect(ledger.records.map((record) => record.attempt)).toEqual([1, 1])
  })
})

describe("request ledger cap", () => {
  test("reaching the cap stops new requests with the request-budget code and keeps every record", async () => {
    const now = { value: 1_000 }
    const { hooks, ledger } = await policyHarness({ phase: discoveryPhase(now.value + 10_000_000), now: () => now.value })
    for (let index = 0; index < REQUEST_LEDGER_CAP; index++) {
      const request = { url: `https://provider.test/${index}` }
      hooks["model.request"]!({ sessionID: `session-${Math.floor(index / 128)}`, kind: "primary" } as never)
      hooks["http.request"]!({ sessionID: `session-${Math.floor(index / 128)}`, kind: "primary", request } as never)
      hooks["http.response"]!({ sessionID: `session-${Math.floor(index / 128)}`, request, response: { status: 200 } } as never)
    }
    expect(ledger.records).toHaveLength(REQUEST_LEDGER_CAP)
    expect(ledger.capped).toBe(false)
    expect(() => hooks["http.request"]!({ sessionID: "session-2", kind: "primary", request: { url: "https://provider.test/cap" } } as never)).toThrow("request ledger")
    expect(ledger.capped).toBe(true)
    expect(ledger.records).toHaveLength(REQUEST_LEDGER_CAP)
  })
})

test("explicit session admission rejects unknown and repeated registrations before transmission", async () => {
  const { hooks, policy, ledger } = await policyHarness({ phase: discoveryPhase(90_000), now: () => 0 })
  expect(() => hooks["model.request"]!(requestEvent("primary", "unregistered") as never)).toThrow("registered session")
  expect(policy.stopCode("unregistered")).toBe("model-config")
  expect(ledger.records).toHaveLength(0)
  expect(() => policy.register({ sessionId: "a", route, phase: discoveryPhase(999_000) })).toThrow("immutable")
})

test("interleaved sessions keep retries, phases and late responses in their own slots", async () => {
  let now = 0
  const { hooks, policy, ledger } = await policyHarness({ phase: discoveryPhase(30_000), now: () => now })
  policy.register({ sessionId: "verify", route, phase: { phase: "verification", deadlineEpochMs: 90_000 } })
  const first = requestEvent("primary", "a"), second = requestEvent("primary", "verify")
  hooks["model.request"]!(first as never); hooks["http.request"]!(first as never)
  hooks["retry"]!(retryEvent({ type: "provider.transport" }, "a") as never)
  hooks["model.request"]!(second as never); hooks["http.request"]!(second as never)
  now = 1_000
  hooks["model.request"]!(first as never); hooks["http.request"]!({ ...first, request: {} } as never)
  hooks["http.response"]!({ ...second, response: { status: 200 } } as never)
  expect(ledger.records.map(({ sessionId, phase, attempt, status }) => ({ sessionId, phase, attempt, status })))
    .toEqual([{ sessionId: "a", phase: "discovery", attempt: 1, status: null }, { sessionId: "verify", phase: "verification", attempt: 1, status: 200 }, { sessionId: "a", phase: "discovery", attempt: 2, status: null }])
  now = 31_000
  hooks["model.request"]!(first as never)
  expect(() => hooks["http.request"]!(first as never)).toThrow("phase deadline")
  hooks["model.request"]!(second as never); hooks["http.request"]!(second as never)
  expect(ledger.records.at(-1)).toMatchObject({ sessionId: "verify", attempt: 1, phase: "verification" })
})

describe("shared route breaker", () => {
  test("headers and body EOF retain the half-open probe until final settlement", async () => {
    const { policy, hooks, probe, ledger } = await halfOpenProbeHarness()
    let finishBody = () => {}
    const response = { ...probe, response: new Response(new ReadableStream<Uint8Array>({ start(controller) { finishBody = () => controller.close() } })) }
    hooks["http.response"]!(response as never)
    policy.settleSession("old")
    expect(policy.evidence().breakerEvents?.some(({ kind }) => kind === "closed")).toBe(false)
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).toThrow("circuit breaker")
    finishBody()
    await response.response.text()
    expect(policy.evidence().breakerEvents?.some(({ kind }) => kind === "closed")).toBe(false)
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).toThrow("circuit breaker")
    expect(ledger.records).toHaveLength(4)
    policy.settleSession("old")
    policy.settleSession("old")
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "closed")).toHaveLength(1)
    expect(policy.evidence().breakerEvents?.at(-1)).toMatchObject({ kind: "closed", sessionId: "old", requestSequence: 4, cooldownUntil: null })
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).not.toThrow()
  })

  for (const kind of ["primary", "compaction"] as const) test(`the next model request closes an EOF-complete probe before session settlement (${kind})`, async () => {
    const { policy, hooks, probe, ledger } = await halfOpenProbeHarness()
    const response = { ...probe, response: new Response("complete") }
    hooks["http.response"]!(response as never)
    await response.response.text()
    const next = requestEvent(kind, "old")
    hooks["model.request"]!(next as never)
    expect(ledger.records).toHaveLength(4)
    expect(policy.evidence().breakerEvents?.at(-1)).toMatchObject({ kind: "closed", sessionId: "old", requestSequence: 4, cooldownUntil: null })
    hooks["http.request"]!(next as never)
    expect(ledger.records.at(-1)).toMatchObject({ sessionId: "old", kind, attempt: 1, sequence: 5 })
    hooks.retry!(retryEvent({ type: "provider.transport" }, "old") as never)
    policy.settleSession("old")
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "closed")).toHaveLength(1)
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "opened")).toHaveLength(1)
    for (const sessionId of ["session-0", "session-1"]) {
      const request = requestEvent("primary", sessionId)
      hooks["model.request"]!(request as never)
      hooks["http.request"]!(request as never)
      hooks.retry!(retryEvent({ type: "provider.transport" }, sessionId) as never)
      expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "opened")).toHaveLength(sessionId === "session-0" ? 1 : 2)
    }
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-2") as never)).toThrow("circuit breaker")
  })

  for (const type of ["provider.transport", "provider.invalid-output"]) test(`a failed EOF-complete probe cannot close at the next model request or final settlement (${type})`, async () => {
    const { policy, hooks, probe, now } = await halfOpenProbeHarness()
    const response = { ...probe, response: new Response("complete") }
    hooks["http.response"]!(response as never)
    await response.response.text()
    hooks.retry!(retryEvent({ type }, "old") as never)
    hooks["model.request"]!(requestEvent("primary", "old") as never)
    policy.settleSession("old")
    expect(policy.evidence().breakerEvents?.some(({ kind }) => kind === "closed")).toBe(false)
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).toThrow("circuit breaker")
    now.value += 30_000
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).not.toThrow()
    expect(policy.evidence().breakerEvents?.at(-1)).toMatchObject({ kind: "probe", sessionId: "session-0" })
  })

  for (const cancellation of ["session", "abort", "body"]) test(`cancellation releases a probe with cooldown instead of successful closure (${cancellation})`, async () => {
    const { policy, hooks, probe, now, abort } = await halfOpenProbeHarness()
    const response = { ...probe, response: cancellation === "body" ? new Response(new ReadableStream<Uint8Array>({ start() {} })) : new Response("complete") }
    hooks["http.response"]!(response as never)
    if (cancellation === "body") await response.response.body!.cancel()
    else {
      await response.response.text()
      if (cancellation === "session") policy.cancelSession("old")
      else abort.abort()
    }
    hooks["model.request"]!(requestEvent("primary", "old") as never)
    policy.settleSession("old")
    expect(policy.evidence().breakerEvents?.some(({ kind }) => kind === "closed")).toBe(false)
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "probe-released")).toHaveLength(1)
    expect(policy.evidence().breakerEvents?.at(-1)).toMatchObject({ kind: "probe-released", sessionId: "old", cooldownUntil: 61_000 })
    now.value = 60_999
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).toThrow("circuit breaker")
    now.value = 61_000
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).not.toThrow()
  })

  test("three distinct failures open one route and only one cooldown probe can send", async () => {
    let now = 1_000
    const { hooks, ledger, policy } = await policyHarness({ phase: discoveryPhase(180_000), now: () => now })
    for (const sessionId of ["a", "b", "session"]) {
      hooks["model.request"]!(requestEvent("primary", sessionId) as never)
      hooks["http.request"]!(requestEvent("primary", sessionId) as never)
      hooks.retry!(retryEvent({ type: "provider.transport" }, sessionId) as never)
      hooks.retry!(retryEvent({ type: "provider.transport" }, sessionId) as never)
    }
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "failure")).toHaveLength(3)
    const denied = requestEvent("primary", "old")
    hooks["model.request"]!(denied as never)
    expect(() => hooks["http.request"]!(denied as never)).toThrow("circuit breaker")
    expect(ledger.records).toHaveLength(3)
    policy.register({ sessionId: "other", phase: discoveryPhase(180_000), route: { ...route, id: "other-model" } })
    hooks["http.request"]!(requestEvent("primary", "other") as never)
    for (const [sessionId, alternate] of [["other-provider", { ...route, providerId: "separate" }], ["other-endpoint", { ...route, endpoint: "https://elsewhere.test/v1" }]] as const) {
      policy.register({ sessionId, phase: discoveryPhase(180_000), route: alternate })
      hooks["http.request"]!(requestEvent("primary", sessionId) as never)
    }
    policy.register({ sessionId: "expired", phase: discoveryPhase(30_000), route })
    now += 30_000
    expect(() => hooks["http.request"]!(requestEvent("primary", "expired") as never)).toThrow("phase deadline")
    expect(policy.evidence().breakerEvents?.some(({ sessionId, kind }) => sessionId === "expired" && kind === "probe")).toBe(false)
    const probe = requestEvent("primary", "old")
    hooks["http.request"]!(probe as never)
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).toThrow("circuit breaker")
    const response = { sessionID: "old", request: probe.request, response: new Response("done") }
    hooks["http.response"]!(response as never)
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).toThrow("circuit breaker")
    await response.response.text()
    policy.settleSession("old")
    hooks["http.request"]!(requestEvent("primary", "session-0") as never)
    expect(policy.evidence().breakerEvents?.map(({ kind }) => kind)).toContain("closed")
  })

  test("429 and terminal provider classes never trip the route", async () => {
    const { hooks, policy } = await policyHarness({ phase: discoveryPhase(180_000), now: () => 1_000 })
    for (const sessionId of ["a", "b", "session"]) {
      const request = requestEvent("primary", sessionId)
      hooks["model.request"]!(request as never); hooks["http.request"]!(request as never)
      hooks["http.response"]!({ ...request, response: new Response("quota", { status: 429 }) } as never)
      hooks.retry!(retryEvent({ type: "provider.rate-limit", status: 429, retryAfterMs: 4_000 }, sessionId) as never)
    }
    expect(policy.evidence().breakerEvents).toEqual([])
    hooks["http.request"]!(requestEvent("primary", "old") as never)
  })

  test("cancelled and non-tripping probes release ownership with bounded cooldown", async () => {
    let now = 1_000
    const { hooks, policy } = await policyHarness({ phase: discoveryPhase(180_000), now: () => now })
    for (const sessionId of ["a", "b", "session"]) {
      hooks["http.request"]!(requestEvent("primary", sessionId) as never)
      hooks.retry!(retryEvent({ type: "provider.timeout" }, sessionId) as never)
    }
    now += 30_000
    hooks["http.request"]!(requestEvent("primary", "old") as never)
    policy.cancelSession("old")
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-0") as never)).toThrow("circuit breaker")
    now += 30_000
    hooks["http.request"]!(requestEvent("primary", "session-0") as never)
    hooks.retry!(retryEvent({ type: "provider.quota", status: 429 }, "session-0") as never)
    policy.cancelSession("old")
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "probe-released")).toHaveLength(2)
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "failure")).toHaveLength(3)
  })

  test("expired failures do not accumulate", async () => {
    let now = 0
    const { hooks, policy } = await policyHarness({ phase: discoveryPhase(180_000), now: () => now })
    for (const sessionId of ["a", "b", "session"]) {
      hooks["http.request"]!(requestEvent("primary", sessionId) as never)
      hooks.retry!(retryEvent({ type: "provider.transport" }, sessionId) as never)
      now += 31_000
    }
    expect(policy.evidence().breakerEvents?.some(({ kind }) => kind === "opened")).toBe(false)
  })
})

describe("shared route breaker", () => {
  for (const failProbe of [false, true]) test(failProbe ? "a qualifying probe failure reopens for a fresh cooldown" : "a late qualifying failure preserves the active half-open probe", async () => {
    let now = 0
    const { policy, hooks } = await policyHarness({ phase: discoveryPhase(180_000), now: () => now })
    // Leave one admitted wire outstanding while three peers trip the route.
    const late = requestEvent("primary", "old")
    hooks["model.request"]!(late as never); hooks["http.request"]!(late as never)
    for (const id of ["a", "b", "session"]) {
      const request = requestEvent("primary", id)
      hooks["model.request"]!(request as never); hooks["http.request"]!(request as never)
      hooks.retry!(retryEvent({ type: "provider.transport" }, id) as never)
    }
    now = 30_000
    const probe = requestEvent("primary", "session-0")
    hooks["model.request"]!(probe as never); hooks["http.request"]!(probe as never)
    const before = policy.evidence().breakerEvents?.filter(({ kind }) => kind === "opened").length
    hooks.retry!(retryEvent({ type: "provider.transport" }, "old") as never)
    expect(policy.evidence().breakerEvents?.filter(({ kind }) => kind === "opened")).toHaveLength(before!)
    now = 60_000
    expect(() => hooks["http.request"]!(requestEvent("primary", "session-1") as never)).toThrow("circuit breaker")
    if (failProbe) {
      hooks.retry!(retryEvent({ type: "provider.transport" }, "session-0") as never)
      expect(policy.evidence().breakerEvents?.at(-1)).toMatchObject({ kind: "opened", sessionId: "session-0", cooldownUntil: 90_000 })
      now = 89_999
      expect(() => hooks["http.request"]!(requestEvent("primary", "session-2") as never)).toThrow("circuit breaker")
      now = 90_000
      expect(() => hooks["http.request"]!(requestEvent("primary", "session-2") as never)).not.toThrow()
    } else {
      const event = { ...probe, response: new Response("complete") }
      hooks["http.response"]!(event as never)
      await event.response.text()
      policy.settleSession("session-0")
      expect(policy.evidence().breakerEvents?.at(-1)).toMatchObject({ kind: "closed", sessionId: "session-0" })
      expect(() => hooks["http.request"]!(requestEvent("primary", "session-2") as never)).not.toThrow()
    }
  })
})
