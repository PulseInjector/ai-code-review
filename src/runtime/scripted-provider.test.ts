import { canonicalizeCandidates, normalizeDiscoveryCandidates } from "../contracts"
import { serviceContextFixture } from "../fixtures/service-context"
import { serviceContextCatalog, serviceSourcePath } from "../service-context"
import { resolveModelRouting } from "../model-routing"
import { z } from "zod"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildWorkerEnvironment, runIsolatedWorker } from "./worker-process"
import type { RequestLedger, Submission } from "./contracts"
import { resultToolResponse } from "./test-provider"
import { resolvePhasePrompt } from "./opencode-v227"
import { verifySalvagedPhase } from "./review-output"
import { hashText } from "../canonical-json"

type Scenario =
  | "kinds"
  | "retry-recovered"
  | "retry-exhausted"
  | "ambiguous"
  | "quota-conflict"
  | "title-failure"
  | "generate-blocked"
  | "compaction-retry-cap"
  | "compaction-terminal"
  | "stream-retry"
  | "attempt-timeout-retry"

type DriverObservation = {
  scenario: Scenario
  sessionID: string
  requests: RequestLedger
  submissions: Submission[]
  turn?: { outcome: string; errorType: string | null }
  outcome?: { kind: string; userMessageId?: string; code?: string; message?: string }
  matchingUserMessages?: number
  userTextSamples?: string[]
  generatedText?: string
  policyStop?: string | null
  primaryAttempts?: number[]
  elapsedMs?: number
  attemptsByKind?: Record<string, number[]>
}

// A scripted OpenAI-compatible endpoint. It classifies each request from its body: the SDK's
// title generation always carries its fixed title instruction, a manual compaction carries the
// summary instruction, a generate call carries its one-off prompt, and everything else is the
// primary model request whose scripted responses the scenario controls.
type RequestKind = "primary" | "compaction" | "title" | "generate"
type ScriptServer = {
  port: number
  counts(): Record<RequestKind, number>
  times: Record<RequestKind, number[]>
  paths: string[]
  stop(): Promise<void>
}

function sseChunk(content: string, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-scripted", object: "chat.completion.chunk", created: 0, model: "scripted-model",
    choices: [{ index: 0, delta: finishReason === null ? { content } : {}, finish_reason: finishReason }],
  })}\n\n`
}

const streamResponse = (text: string): Response => new Response(
  new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode(sseChunk(text, null)))
      controller.enqueue(encoder.encode(sseChunk("", "stop")))
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
  }),
  { status: 200, headers: { "content-type": "text/event-stream" } },
)

const errorResponse = (status: number, body: Record<string, unknown>, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

// OpenAI's account-cap phrasing on HTTP 429: the status alone looks like a throttle, but the
// insufficient_quota code makes the SDK classify the failure as provider.quota.
const insufficientQuotaResponse = (): Response =>
  errorResponse(429, { error: { message: "You exceeded your current quota limits, please check your plan and billing details.", code: "insufficient_quota" } }, { "x-should-retry": "true" })

function classifyKind(body: string): RequestKind {
  if (body.includes("Reply with only the title.")) return "title"
  if (body.includes("You MUST summarize the conversation")) return "compaction"
  if (body.includes("Say done.")) return "generate"
  return "primary"
}

async function startScriptServer(script: (kind: RequestKind, kindIndex: number) => Response | Promise<Response>): Promise<ScriptServer> {
  const counts: Record<RequestKind, number> = { primary: 0, compaction: 0, title: 0, generate: 0 }
  const times: ScriptServer["times"] = { primary: [], compaction: [], title: [], generate: [] }
  const paths: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
      paths.push(new URL(request.url).pathname)
      const body = JSON.stringify(JSON.parse(await request.text()))
      const kind = classifyKind(body)
      counts[kind] += 1
      times[kind].push(performance.now())
      return await script(kind, counts[kind])
    },
  })
  const port = server.port
  if (port === undefined) throw new Error("the scripted server did not bind a port")
  return { port, counts: () => ({ ...counts }), times, paths, stop: () => server.stop(true) }
}

async function driveScenario(
  scenario: Scenario,
  script: (kind: RequestKind, kindIndex: number) => Response | Promise<Response>,
  timeoutMs = 90_000,
  limits: { phaseMs?: number; requestMs?: number; sendAdmissionMs?: number } = {},
): Promise<DriverObservation & { serverCounts: Record<RequestKind, number>; times: ScriptServer["times"]; paths: string[] }> {
  const root = await mkdtemp(join(tmpdir(), "scripted-provider-"))
  const server = await startScriptServer(script)
  try {
    const home = join(root, "home")
    for (const name of ["config", "cache", "data", "state", "tmp"]) await mkdir(join(home, name), { recursive: true, mode: 0o700 })
    const material = join(root, "material")
    await mkdir(material)
    const configPath = join(root, "driver-config.json")
    const outputPath = join(root, "driver-output.json")
    await writeFile(configPath, JSON.stringify({
      scenario,
      baseURL: `http://127.0.0.1:${server.port}/v1`,
      configDirectory: join(home, "config"),
      materialDirectory: material,
      ...limits,
    }), { mode: 0o600 })
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "scripted-provider-driver.ts"), configPath, outputPath], {
      cwd: material,
      env: buildWorkerEnvironment({ runDirectory: home, apiKey: "scripted-provider-key" }),
      stdout: "pipe", stderr: "pipe", stdin: "ignore",
    })
    const exited = await Promise.race([
      child.exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the scripted driver exceeded the gate timeout")), timeoutMs)),
    ])
    const stderr = await new Response(child.stderr).text()
    let observation: DriverObservation | undefined
    try {
      observation = JSON.parse(await readFile(outputPath, "utf8")) as DriverObservation
    } catch {
      observation = undefined
    }
    if (exited !== 0) {
      const detail = observation?.outcome?.message ?? stderr.trim() ?? ""
      const samples = observation?.userTextSamples !== undefined ? `; user texts: ${JSON.stringify(observation.userTextSamples)}` : ""
      throw new Error(`scripted driver failed: ${detail || "no diagnostic output"}${samples}`)
    }
    if (observation === undefined) throw new Error("scripted driver wrote no observation")
    return { ...observation, serverCounts: server.counts(), times: server.times, paths: server.paths }
  } finally {
    await server.stop()
    await rm(root, { recursive: true, force: true })
  }
}

// The real SDK must account for each supported request kind, enforce
// retry decisions on the wire, and reject the standalone generate path before transmission.
test("primary, foreground compaction, and optional title each succeed with one recorded POST", async () => {
  const observation = await driveScenario("kinds", (kind) => streamResponse(kind === "compaction" ? "## Objective\n- Review the change." : "OK"))
  const kinds = observation.requests.records.map((record) => record.kind)
  expect(kinds).toContain("primary")
  expect(kinds).toContain("title")
  expect(kinds).toContain("compaction")
  expect(observation.requests.records.every((record) => record.sessionId === observation.sessionID)).toBe(true)
  expect(observation.requests.records.filter((record) => record.outcome === "response")).toHaveLength(observation.requests.records.length)
  expect(observation.requests.capped).toBe(false)
  expect(observation.turn?.outcome).toBe("succeeded")
  expect(observation.serverCounts).toEqual({ primary: 1, compaction: 1, title: 1, generate: 0 })
  expect(observation.attemptsByKind).toEqual({ primary: [1], compaction: [1], title: [1] })
}, 120_000)

test("primary retries observe Retry-After and the third attempt succeeds", async () => {
  const observation = await driveScenario("retry-recovered", (kind, index) => {
    if (kind === "primary" && index === 1) return errorResponse(429, { error: "rate limit" }, { "retry-after": "2" })
    if (kind === "primary" && index === 2) return errorResponse(500, { error: "server unavailable" })
    return streamResponse("OK")
  })
  const attempts = observation.requests.records.filter((record) => record.kind === "primary").map((record) => record.attempt)
  expect(attempts).toEqual([1, 2, 3])
  expect(observation.requests.records.at(-1)?.status).toBe(200)
  expect(observation.turn?.outcome).toBe("succeeded")
  expect(observation.serverCounts.title).toBe(0)
  expect(observation.serverCounts.primary).toBe(3)
  const [first, second, third] = observation.times.primary
  expect(second! - first!).toBeGreaterThanOrEqual(2_000)
  expect(third! - second!).toBeGreaterThanOrEqual(2_000)
}, 120_000)

test("a Retry-After longer than the phase budget does not schedule another POST", async () => {
  const observation = await driveScenario("retry-exhausted", () => errorResponse(429, { error: "rate limit" }, { "retry-after": "180" }))
  expect(observation.serverCounts.primary).toBe(1)
  expect(observation.attemptsByKind?.primary).toEqual([1])
  expect(observation.turn).toEqual({ outcome: "failed", errorType: "provider.rate-limit" })
  expect(observation.policyStop).toBe("discovery-timeout")
}, 120_000)

test("a primary stream transport error keeps its retry record after HTTP 200", async () => {
  const observation = await driveScenario("stream-retry", (kind, index) => {
    if (kind !== "primary" || index !== 1) return streamResponse("OK")
    return new Response(new ReadableStream({ start(controller) {
      setTimeout(() => controller.error(new Error("scripted stream disconnect")), 10)
    } }), { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  expect(observation.attemptsByKind?.primary).toEqual([1, 2])
  expect(observation.requests.records.filter(({ kind }) => kind === "primary").map(({ outcome }) => outcome)).toEqual(["transport-error", "response"])
  expect(observation.serverCounts.primary).toBe(2)
  expect(observation.serverCounts.title).toBe(0)
}, 120_000)

test("a stalled attempt retries with a fresh request deadline while phase time remains", async () => {
  const observation = await driveScenario("attempt-timeout-retry", async (kind, index) => {
    if (kind === "primary" && index === 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      return streamResponse("late response")
    }
    return streamResponse("OK")
  }, 120_000, { phaseMs: 20_000, requestMs: 500, sendAdmissionMs: 250 })
  const attempts = observation.requests.records.filter(({ kind }) => kind === "primary")
  expect(attempts.map(({ attempt }) => attempt)).toEqual([1, 2])
  expect(attempts[0]).toMatchObject({ outcome: "transport-error", failureClass: "transport" })
  expect(attempts[1]?.deadlineEpochMs).toBeGreaterThan(attempts[0]?.deadlineEpochMs ?? Number.POSITIVE_INFINITY)
  expect(attempts[1]?.status).toBe(200)
  expect(observation.turn?.outcome).toBe("succeeded")
  expect(observation.serverCounts.primary).toBe(2)
}, 120_000)

test("a third retry never reaches the provider and the session fails with the transport error", async () => {
  const observation = await driveScenario("retry-exhausted", (kind) => kind === "primary" ? errorResponse(500, { error: "server unavailable" }) : streamResponse("OK"))
  const primary = observation.requests.records.filter((record) => record.kind === "primary")
  expect(primary).toHaveLength(3)
  expect(primary.map((record) => record.attempt)).toEqual([1, 2, 3])
  // The provider itself never saw a fourth request.
  expect(observation.serverCounts.primary).toBe(3)
  expect(observation.turn?.outcome).toBe("failed")
  expect(observation.turn?.errorType).toBe("provider.internal")
}, 120_000)

test("an ambiguous prompt response recovers through the same session and uses only one user message", async () => {
  const observation = await driveScenario("ambiguous", () => streamResponse("OK"))
  expect(observation.outcome).toMatchObject({ kind: "accepted" })
  expect(observation.matchingUserMessages).toBe(1)
  expect(observation.submissions.map(({ kind }) => kind)).toEqual(["submitting", "accepted"])
  expect(observation.requests.records.filter((record) => record.kind === "primary")).toHaveLength(1)
  expect(observation.turn?.outcome).toBe("succeeded")
}, 120_000)

const authWithRetryHint = () => errorResponse(401, { error: { message: "invalid key" } }, { "x-should-retry": "true" })

test("standalone SDK generate is rejected before it can retry a credential error", async () => {
  const observation = await driveScenario("generate-blocked", authWithRetryHint)
  expect(observation.serverCounts.generate).toBe(0)
  expect(observation.paths).toEqual([])
  expect(observation.attemptsByKind?.generate).toBeUndefined()
  expect(observation.outcome?.kind).toBe("generate-failed")
  expect(observation.policyStop).toBe("model-config")
  expect(observation.generatedText).toBeUndefined()
}, 120_000)

const redirectScenarios: Array<[RequestKind, Scenario]> = [
  ["primary", "retry-exhausted"], ["compaction", "compaction-terminal"], ["title", "title-failure"],
]
for (const [target, scenario] of redirectScenarios) {
  test(`the embedded transport never follows a ${target} POST redirect`, async () => {
    const observation = await driveScenario(scenario, (kind, index) => kind === target && index <= 5
      ? new Response(null, { status: 307, headers: { location: `/redirect/${index}` } })
      : streamResponse("OK"))
    expect(observation.paths.every((path) => !path.startsWith("/redirect/"))).toBe(true)
    expect(observation.serverCounts[target]).toBe(1)
    expect(observation.attemptsByKind?.[target]).toEqual([1])
    expect(observation.requests.records.find(({ kind }) => kind === target)?.status).toBe(307)
  }, 120_000)
}

test("compaction requests retry through the hook and stop at three wire attempts", async () => {
  const observation = await driveScenario("compaction-retry-cap", (kind) => kind === "compaction" ? errorResponse(500, { error: "server unavailable" }) : streamResponse("OK"))
  expect(observation.attemptsByKind?.compaction).toEqual([1, 2, 3])
  expect(observation.serverCounts.compaction).toBe(3)
  // The deterministic delays are 1,000 and 2,000 ms, so the exhausted compaction cannot be faster.
  expect(observation.elapsedMs ?? 0).toBeGreaterThanOrEqual(3_000)
}, 120_000)

for (const [failure, response] of [
  ["payload rejection", () => errorResponse(413, { error: "payload too large" })],
  ["invalid summary", () => streamResponse("No template headings")],
] as const) {
  test(`a compaction ${failure} cannot trigger an unapproved resend`, async () => {
    const observation = await driveScenario("compaction-terminal", (kind) => kind === "compaction" ? response() : streamResponse("OK"))
    expect(observation.serverCounts.compaction).toBe(1)
    expect(observation.attemptsByKind?.compaction).toEqual([1])
    expect(observation.policyStop).toBe("model-format")
  }, 120_000)
}

test("a failed title request is recorded once and the SDK never retries it", async () => {
  const observation = await driveScenario("title-failure", (kind) => kind === "title" ? errorResponse(500, { error: "server unavailable" }, { "x-should-retry": "true" }) : streamResponse("OK"))
  expect(observation.attemptsByKind?.title).toEqual([1])
  expect(observation.serverCounts.title).toBe(1)
  expect(observation.requests.records.find((record) => record.kind === "title")?.status).toBe(500)
  expect(observation.turn?.outcome).toBe("succeeded")
}, 120_000)

test("a 429 insufficient_quota is classified provider.quota and never retries despite the status", async () => {
  const observation = await driveScenario("quota-conflict", (kind) => kind === "primary" ? insufficientQuotaResponse() : streamResponse("OK"))
  expect(observation.attemptsByKind?.primary).toEqual([1])
  expect(observation.serverCounts.primary).toBe(1)
  expect(observation.requests.records.find((record) => record.kind === "primary")).toMatchObject({ status: 429, failureClass: "quota" })
  expect(observation.turn?.outcome).toBe("failed")
  expect(observation.turn?.errorType).toBe("provider.quota")
}, 120_000)

test("primary ignores a provider retry hint on HTTP 401", async () => {
  const observation = await driveScenario("retry-exhausted", authWithRetryHint)
  expect(observation.serverCounts.primary).toBe(1)
  expect(observation.attemptsByKind?.primary).toEqual([1])
  expect(observation.requests.records.find((record) => record.kind === "primary")?.failureClass).toBe("auth")
  expect(observation.turn).toEqual({ outcome: "failed", errorType: "provider.auth" })
}, 120_000)

test("a discovery signal delivered during verification does not interrupt it", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-stale-discovery-"))
  const material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true })
  await writeFile(join(material, "head/change.txt"), "change\n")
  const reference = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } as const
  const discovery = JSON.stringify({ candidates: [{ id: "C-1", changeLocation: reference, trigger: "trigger", consequence: "consequence", rootCause: "cause", citations: [reference] }] })
  const verification = JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "reject", reason: "trigger is guarded", evidence: [reference] }] })
  const verificationStarted = Promise.withResolvers<void>()
  const verificationResponse = Promise.withResolvers<Response>()
  const submitted = new Set<string>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.text()
    const phase = body.includes("Verification phase") ? "verify" : "discover"
    if (submitted.has(phase)) return streamResponse("Done")
    submitted.add(phase)
    if (phase === "verify") {
      verificationStarted.resolve()
      return verificationResponse.promise
    }
    return resultToolResponse("review_submit_discovery", discovery)
  } })
  const pending = runIsolatedWorker({
    runDirectory: root, materialDirectory: material,
    routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "scripted-model" } }),
    apiKey: "scripted-provider-key", timeoutMs: 12_000, cleanupGraceMs: 1_000,
    phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [reference.path], includedFiles: [{ side: reference.side, path: reference.path }] },
    prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase" }],
  })
  try {
    const active = await Promise.race([verificationStarted.promise.then(() => true), pending.then(() => false)])
    expect(active).toBe(true)
    const { pid } = JSON.parse(await readFile(join(root, "runtime/process.json"), "utf8"))
    process.kill(pid, "SIGUSR2")
    await Bun.sleep(50)
    verificationResponse.resolve(resultToolResponse("review_submit_verification", verification))
    const result = await pending
    expect(result.status).toBe("complete")
    expect(result.sessions.map(({ name, status }) => [name, status])).toEqual([["discover", "complete"], ["verify", "complete"]])
  } finally {
    verificationResponse.resolve(resultToolResponse("review_submit_verification", verification))
    await server.stop(true)
    await pending.catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

test("one host sends discovery and verification to their configured model IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "phase-routing-"))
  const material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true })
  await writeFile(join(material, "head/change.txt"), "change\n")
  const reference = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } as const
  const ids: string[] = []
  const submitted = new Set<string>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = z.object({ model: z.string() }).parse(await request.json())
    ids.push(body.model)
    if (submitted.has(body.model)) return streamResponse("Done")
    submitted.add(body.model)
    return body.model === "primary"
      ? resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [{ id: "C-1", changeLocation: reference, trigger: "trigger", consequence: "effect", rootCause: "cause", citations: [reference] }] }))
      : resultToolResponse("review_submit_verification", JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "reject", reason: "guarded", evidence: [reference] }] }))
  } })
  try {
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "primary", REVIEW_VERIFICATION_MODEL_ID: "candidate" } }),
      apiKey: "routing-test-key", timeoutMs: 20_000, cleanupGraceMs: 1_000,
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [reference.path], includedFiles: [{ side: reference.side, path: reference.path }] },
      prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase" }],
    })
    expect(result.status).toBe("complete")
    expect(ids.filter((id) => id === "primary").length).toBeGreaterThan(0)
    expect(ids.filter((id) => id === "candidate").length).toBeGreaterThan(0)
    expect(ids.every((id, index) => id === "primary" ? !ids.slice(0, index).includes("candidate") : id === "candidate")).toBe(true)
    expect(result.sessions.map(({ modelId, sessionRole, usage }) => ({ modelId, sessionRole, usage: usage.kind })))
      .toEqual([{ modelId: "primary", sessionRole: "discover", usage: "known" }, { modelId: "candidate", sessionRole: "verify", usage: "known" }])
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("the worker rejects invalid external citations in both phases before accepting corrected submissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "service-citation-worker-"))
  const material = join(root, "material")
  const bundle = serviceContextFixture({ orders: "x".repeat(500) + "\n", stock: "x".repeat(499) + "\ny\n" })
  const source = bundle.sources[0]!
  const external = { sourceId: source.sourceId, sourceDigest: source.sha256, startLine: 1, endLine: 1, excerpt: source.text.trimEnd() }
  const tooLongSource = bundle.sources[1]!
  const tooLong = { sourceId: tooLongSource.sourceId, sourceDigest: tooLongSource.sha256, startLine: 1, endLine: 2, excerpt: tooLongSource.text.trimEnd() }
  const blank = { ...external, excerpt: " \t" }
  const local = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } as const
  const calls = new Map<string, number>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { model } = z.object({ model: z.string() }).parse(await request.json())
    const call = (calls.get(model) ?? 0) + 1
    calls.set(model, call)
    if (call > 2) return streamResponse("Done")
    if (model === "discovery") return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [{
      id: "C-1", changeLocation: local, trigger: "request", consequence: "wrong response", rootCause: "incompatible change", citations: [local],
      externalCitations: [call === 1 ? blank : external],
    }] }))
    return resultToolResponse("review_submit_verification", JSON.stringify({ verifications: [{
      candidateId: "C-1", decision: "keep", reason: "The contract applies", evidence: [local], externalEvidence: call === 1 ? [tooLong] : [external],
    }] }))
  } })
  try {
    await mkdir(join(material, "head"), { recursive: true })
    await mkdir(join(material, "contracts"))
    await writeFile(join(material, "head/change.txt"), "change\n")
    await writeFile(join(material, serviceSourcePath(source.sourceId)), source.text)
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material, apiKey: "loopback-only", timeoutMs: 20_000, cleanupGraceMs: 1_000,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:" + server.port + "/v1", REVIEW_MODEL_ID: "discovery", REVIEW_VERIFICATION_MODEL_ID: "verification" } }),
      phaseValidation: { snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) },
        deletedAnchors: [], changedHeadPaths: [local.path], includedFiles: [{ side: local.side, path: local.path }], serviceContext: serviceContextCatalog(bundle) },
      prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase" }],
    })
    expect(result.status).toBe("complete")
    expect(result.sessions.map(({ name, outputSubmissions }) => [name, outputSubmissions?.records.map(({ status }) => status)]))
      .toEqual([["discover", ["rejected", "accepted"]], ["verify", ["rejected", "accepted"]]])
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("normalized discovery candidates survive accepted verification salvage before idle", async () => {
  const root = await mkdtemp(join(tmpdir(), "normalized-salvage-"))
  const material = join(root, "material")
  const bundle = serviceContextFixture({ orders: "Orders contract.\n", stock: "Stock contract.\n" })
  const [orders, stock] = bundle.sources
  const local = { side: "head" as const, path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" }
  const external = (source: NonNullable<typeof orders>) => ({ sourceId: source.sourceId, sourceDigest: source.sha256, startLine: 1, endLine: 1, excerpt: source.text.trimEnd() })
  const candidates = [{ id: "C-1", changeLocation: local, trigger: "empty", consequence: "bad result", rootCause: "empty result", citations: [local], externalCitations: [] },
    { id: "C-2", changeLocation: local, trigger: "stock", consequence: "bad result", rootCause: "stock contract", citations: [local], externalCitations: [external(stock!), external(orders!)] }]
  const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
  let verifyCalls = 0
  let verificationBody = ""
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.text()
    if (body.includes("Verification phase")) {
      verifyCalls += 1
      verificationBody = body
      if (verifyCalls > 1) return new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { "content-type": "text/event-stream" } })
      return resultToolResponse("review_submit_verification", JSON.stringify({ verifications: candidates.map(({ id }) => ({ candidateId: id, decision: "reject", reason: "guarded", evidence: [local] })) }))
    }
    return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates }))
  } })
  try {
    await mkdir(join(material, "head"), { recursive: true })
    await mkdir(join(material, "contracts"), { recursive: true })
    await writeFile(join(material, "head/change.txt"), "change\n")
    for (const source of bundle.sources) await writeFile(join(material, serviceSourcePath(source.sourceId)), source.text)
    const started = Date.now()
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "scripted-provider-key", timeoutMs: 12_000, cleanupGraceMs: 1_000,
      phaseDeadlines: { prepareInitEpochMs: started + 2_000, discoveryEpochMs: started + 3_000, analysisStopEpochMs: started + 6_000, workerKillEpochMs: started + 9_000, finalEpochMs: started + 12_000, requestLimits: { requestMs: 3_000, batchMs: 3_000, batchAdmissionMs: 100, sendAdmissionMs: 100 } },
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "scripted-model" } }),
      phaseValidation: { snapshot, deletedAnchors: [], changedHeadPaths: [local.path], includedFiles: [{ side: local.side, path: local.path }], serviceContext: serviceContextCatalog(bundle) },
      prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase: {{PREVIOUS_PHASE_OUTPUT}}" }],
    })
    expect(result.status).toBe("timeout")
    const session = result.sessions.find(({ name }) => name === "verify")
    expect(session).toMatchObject({ status: "timeout", salvage: { kind: "accepted" } })
    const discoveryReceipt = result.acceptedOutputs?.find(({ phase }) => phase === "discover")
    expect(discoveryReceipt && JSON.parse(discoveryReceipt.text).candidates).toEqual(candidates)
    const normalized = normalizeDiscoveryCandidates(candidates)
    const expectedPrompt = resolvePhasePrompt("Verification phase: {{PREVIOUS_PHASE_OUTPUT}}", JSON.stringify({ candidates: normalized, identities: canonicalizeCandidates(normalized, snapshot).occurrences }))
    const request = z.object({ messages: z.array(z.looseObject({ content: z.union([z.string(), z.array(z.looseObject({ text: z.string().optional() }))]).nullish() })) }).parse(JSON.parse(verificationBody))
    const promptText = request.messages.map(({ content }) => typeof content === "string" ? content : content?.map(({ text }) => text ?? "").join("\n") ?? "").join("\n")
    expect(promptText).toContain(JSON.stringify({ candidates: normalized, identities: canonicalizeCandidates(normalized, snapshot).occurrences }))
    expect(promptText).not.toContain("externalCitations\":[]")
    expect(session && verifySalvagedPhase(session, result, { promptDigest: hashText(expectedPrompt), snapshot, phase: "verify", candidateIds: normalized.map(({ id }) => id) })).toBeDefined()
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 20_000)

const batchScenarios = [
  { name: "verification batches receive occurrence IDs from the complete discovery set", mode: "normal" },
  { name: "step exhaustion in a second verification batch retains the first batch", mode: "step" },
  { name: "a rendered verification batch over its UTF-8 limit sends no model request", mode: "bytes" },
] as const
for (const scenario of batchScenarios) test(scenario.name, async () => {
  const root = await mkdtemp(join(tmpdir(), "global-occurrence-")), material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true })
  await writeFile(join(material, "head/change.txt"), "change\n")
  const reference = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } as const
  const candidates = Array.from({ length: 5 }, (_, index) => ({ id: `C-${index + 1}`, changeLocation: reference, trigger: "trigger", consequence: "effect", rootCause: "same cause", citations: [reference] }))
  const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
  const seen: unknown[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.text()
    if (body.includes('"tool_choice":"none"')) return streamResponse("Done")
    const match = /Batch candidates: (.+)/u.exec(body)
    if (!match) return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates }))
    // Decode the JSON string embedded in the provider's messages before parsing the batch.
    const messages = z.object({ messages: z.array(z.looseObject({ content: z.union([z.string(), z.array(z.looseObject({ text: z.string().optional() }))]).nullish() })) }).parse(JSON.parse(body)).messages
    const text = messages.map(({ content }) => typeof content === "string" ? content : content?.map(({ text }) => text ?? "").join("\n") ?? "").find((value) => value.includes("Batch candidates: ")) ?? ""
    const batchText = text.slice(text.indexOf("Batch candidates: ") + "Batch candidates: ".length)
    const batch = z.object({ candidates: z.array(z.object({ id: z.string() })), identities: z.array(z.object({ occurrenceId: z.string(), canonicalId: z.string(), modelId: z.string() })) }).parse(JSON.parse(batchText))
    if (scenario.mode === "step" && batch.candidates[0]?.id === "C-5") {
      return resultToolResponse("read", JSON.stringify({ path: "head/change.txt" }))
    }
    seen.push(batch.identities)
    return resultToolResponse("review_submit_verification", JSON.stringify({ verifications: batch.candidates.map(({ id }) => ({ candidateId: id, decision: "reject", reason: "guarded", evidence: [reference] })) }))
  } })
  try {
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "scripted-model" } }),
      apiKey: "scripted-provider-key", timeoutMs: 20_000, cleanupGraceMs: 1_000,
      phaseValidation: { deletedAnchors: [], snapshot, changedHeadPaths: [reference.path], includedFiles: [{ side: reference.side, path: reference.path }] },
      prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify",
        text: "Batch candidates: {{PREVIOUS_PHASE_OUTPUT}}" + (scenario.mode === "bytes" ? "\n" + "雪".repeat(87_300) : "") }],
    })
    if (scenario.mode === "bytes") {
      expect(result).toMatchObject({ status: "failed", code: "request-budget" })
      expect(result.sessions.slice(1)).toMatchObject([{ name: "verify", code: "request-budget" }, { name: "verify-1", code: "request-budget" }])
      expect(result.submissions).toHaveLength(1)
      expect(result.acceptedOutputs?.map(({ phase }) => phase)).toEqual(["discover"])
      expect(seen).toEqual([])
      return
    }
    if (scenario.mode === "step") {
      expect(result).toMatchObject({ status: "failed", code: "step-budget-exhausted", sessions: [
        { name: "discover", status: "complete" }, { name: "verify", status: "complete" },
        { name: "verify-1", status: "failed", code: "step-budget-exhausted" },
      ] })
      expect(result.acceptedOutputs?.map(({ phase }) => phase)).toEqual(["discover", "verify"])
      expect(result.requests.records.every(({ status }) => status === 200)).toBe(true)
      return
    }
    expect(result.status).toBe("complete")
    expect(result).toMatchObject({ acceptedOutputsCapped: false, breakerEvents: [], breakerEventsCapped: false })
    expect(result.acceptedOutputs).toHaveLength(3)
    expect(seen).toEqual([canonicalizeCandidates(candidates, snapshot).occurrences.slice(0, 4), canonicalizeCandidates(candidates, snapshot).occurrences.slice(4)])
    expect(seen[1]).toMatchObject([{ occurrenceId: expect.stringMatching(/-5$/u), modelId: "C-5" }])
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 30_000)

for (const stop of ["interrupted", "deadline", "transport"] as const) {
  test(`a ${stop} session preserves usage from its completed earlier request`, async () => {
    const root = await mkdtemp(join(tmpdir(), "settled-subtotal-")), material = join(root, "material")
    await mkdir(join(material, "head"), { recursive: true })
    await writeFile(join(material, "head/change.txt"), "change\n")
    let requests = 0
    const secondRequest = Promise.withResolvers<void>()
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
      if (++requests === 1) {
        const body = await resultToolResponse("read", JSON.stringify({ path: "head/change.txt", offset: 1, limit: 1 })).text()
        const usage = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 3 }, completion_tokens: 7, completion_tokens_details: { reasoning_tokens: 2 } } })}\n\n`
        return new Response(body.replace("data: [DONE]", `${usage}data: [DONE]`), { headers: { "content-type": "text/event-stream" } })
      }
      secondRequest.resolve()
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(sseChunk("unfinished", null)))
        if (stop === "transport") setTimeout(() => controller.error(new Error("stream disconnected")), 10)
      } }), { headers: { "content-type": "text/event-stream" } })
    } })
    const started = Date.now()
    const pending = runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "scripted-model" } }), apiKey: "scripted-provider-key", timeoutMs: 12_000, cleanupGraceMs: 1_000,
      phaseDeadlines: { prepareInitEpochMs: started + 5_000, discoveryEpochMs: started + 6_000, analysisStopEpochMs: started + 9_000, workerKillEpochMs: started + 11_000, finalEpochMs: started + 12_000, requestLimits: { requestMs: 10_000, batchMs: 10_000, batchAdmissionMs: 100, sendAdmissionMs: 100 } },
      prompts: [{ name: "smoke", text: "Read head/change.txt, then explain it." }],
    })
    try {
      expect(await Promise.race([secondRequest.promise.then(() => true), pending.then(() => false)])).toBe(true)
      if (stop === "interrupted") {
        const processRecord = z.object({ pid: z.number() }).parse(JSON.parse(await readFile(join(root, "runtime/process.json"), "utf8")))
        process.kill(processRecord.pid, "SIGINT")
      }
      const result = await pending
      expect(result.sessions[0]?.usage).toMatchObject({ kind: "unknown", settled: { uncachedInput: 12, cacheRead: 5, cacheWrite: 3, visibleOutput: 5, reasoningOutput: 2, missing: { uncachedInput: 1 } } })
      expect(result.usage).toMatchObject({ kind: "unknown", settled: { uncachedInput: 12, visibleOutput: 5 } })
    } finally { await server.stop(true); await pending.catch(() => undefined); await rm(root, { recursive: true, force: true }) }
  }, 20_000)
}
