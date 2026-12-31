import { expect, test } from "bun:test"
import { z } from "zod"
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SPECIALISTS, specialistSessionName, type PlannedDiscovery } from "../orchestration"
import { resolveModelRouting } from "../model-routing"
import { runIsolatedWorker } from "./worker-process"
import { resultToolResponse } from "./test-provider"
import { runtimeResultSchema, type RuntimeResult } from "./contracts"
const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
const plan: PlannedDiscovery = { kind: "specialists", tier: "full", roles: SPECIALISTS.map(({ id }) => id), maxStepsPerRole: 12, reasons: ["test"] }
const reference = { side: "head", path: "A.java", startLine: 1, endLine: 1, excerpt: "broken();" } as const
const done = () => new Response(`data: ${JSON.stringify({ id: "finish", object: "chat.completion.chunk", created: 0, model: "primary", choices: [{ index: 0, delta: { content: "Done" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "finish", object: "chat.completion.chunk", created: 0, model: "primary", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })

for (const scenario of ["complete", "invalid-role", "signal", "fatal"] as const) test(`concurrent specialists: ${scenario}`, async () => {
  const root = await mkdtemp(join(tmpdir(), "specialist-worker-")), material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true }); await writeFile(join(material, "head/A.java"), "broken();\n")
  const starts = new Set<string>(), submitted = new Set<string>(), allStarted = Promise.withResolvers<void>(), slow = Promise.withResolvers<Response>()
  let overlap = 0, maxOverlap = 0, verificationRequests = 0
  const models: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = z.object({ model: z.string() }).passthrough().parse(await request.json())
    const text = JSON.stringify(body), spec = SPECIALISTS.find(({ id }) => text.includes(`ROLE_${id}`))
    models.push(body.model)
    if (!spec) {
      verificationRequests++
      if (submitted.has("verify")) return done()
      submitted.add("verify")
      const roles = scenario === "complete" ? SPECIALISTS : SPECIALISTS.filter(({ id }) => id !== "contract")
      return resultToolResponse("review_submit_verification", JSON.stringify({ verifications: roles.map(({ prefix }) => ({ candidateId: `${prefix}-1`, decision: "reject", reason: "guarded", evidence: [reference] })) }))
    }
    if (submitted.has(spec.id)) return done()
    submitted.add(spec.id); starts.add(spec.id); overlap++; maxOverlap = Math.max(maxOverlap, overlap)
    if (starts.size === SPECIALISTS.length) allStarted.resolve()
    await allStarted.promise
    overlap--
    if (scenario === "fatal" && spec.id === "contract") return Response.json({ error: { message: "invalid API key", type: "invalid_api_key" } }, { status: 401 })
    if (scenario === "invalid-role" && spec.id === "contract") return done()
    if (scenario === "signal" && spec.id === "contract") return slow.promise
    return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [{ id: "local-1", changeLocation: reference, trigger: "trigger", consequence: "effect", rootCause: `cause ${spec.id}`, citations: [reference] }] }))
  } })
  let pending: Promise<RuntimeResult> | undefined
  try {
    pending = runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "primary", REVIEW_VERIFICATION_MODEL_ID: "verifier" } }),
      apiKey: "specialist-test-key", timeoutMs: 20_000, cleanupGraceMs: 1_000,
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [reference.path], includedFiles: [{ side: reference.side, path: reference.path }] },
      discovery: { plan, snapshot, jobs: SPECIALISTS.map(({ id }) => ({ role: id, text: `ROLE_${id}: inspect the snapshot and submit final discovery.` })) },
      prompts: [{ name: "discover", text: "Discovery" }, { name: "verify", text: "Verify the candidates: {{PREVIOUS_PHASE_OUTPUT}}" }],
    })
    if (scenario === "signal") {
      const stopAt = Date.now() + 8_000
      let ready = false
      while (Date.now() < stopAt) {
        const progress = await readFile(join(root, "runtime/result.json.progress.json"), "utf8").then((value) => JSON.parse(value), () => null)
        ready = progress?.record.sessions.filter((session: { status: string }) => session.status === "complete").length === 2
        if (ready) break
        await Bun.sleep(20)
      }
      expect(ready).toBe(true)
      const { pid } = JSON.parse(await readFile(join(root, "runtime/process.json"), "utf8"))
      process.kill(pid, "SIGUSR2")
    }
    const result = runtimeResultSchema.parse(await pending)
    expect(maxOverlap).toBe(3)
    if (scenario === "fatal") {
      expect(result.status).toBe("failed")
      if (result.status !== "complete") expect(result.code).toBe("model-auth")
      expect(verificationRequests).toBe(0)
    } else {
      expect(result.status).toBe("complete")
      expect(verificationRequests).toBeGreaterThan(0)
      const expected = scenario === "complete" ? 3 : 2
      expect(result.sessions.filter(({ name, status }) => name.startsWith("discover-") && status === "complete")).toHaveLength(expected)
      expect(result.sessions.find(({ name }) => name === "verify")?.status).toBe("complete")
      expect(result.submissions.filter(({ name }) => name.startsWith("discover-")).map(({ sessionId }) => sessionId).length).toBe(3)
      expect(new Set(result.submissions.map(({ sessionId }) => sessionId)).size).toBe(result.submissions.length)
      expect(models).toContain("verifier")
    }
    expect(result.readBudget.consumedBytes).toBeLessThanOrEqual(512 * 1024)
    expect(result.requests.records.length).toBeLessThanOrEqual(256)
    for (const spec of SPECIALISTS) expect(result.sessions.some(({ name }) => name === specialistSessionName(spec.id))).toBe(true)
  } finally { slow.resolve(done()); await server.stop(true); await pending?.catch(() => undefined); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("concurrent reads share the 512 KiB ceiling and stop every role on exhaustion", async () => {
  const root = await mkdtemp(join(tmpdir(), "specialist-read-budget-")), material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true })
  await writeFile(join(material, "head/A.java"), Array.from({ length: 100 }, (_, index) => `${index} ${"x".repeat(1_000)}`).join("\n"))
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return resultToolResponse("read", JSON.stringify({ path: "head/A.java", offset: 1, limit: 100 }))
  } })
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "primary" } }),
      apiKey: "read-budget-test-key", timeoutMs: 30_000, cleanupGraceMs: 1_000,
      discovery: { plan, snapshot, jobs: SPECIALISTS.map(({ id }) => ({ role: id, text: `ROLE_${id}: read the snapshot.` })) },
      prompts: [{ name: "discover", text: "Discovery" }, { name: "verify", text: "Verification" }],
    })
    expect(result.status).toBe("read-budget-exhausted")
    if (result.status !== "complete") expect(result.code).toBe("read-budget")
    expect(result.readBudget.consumedBytes).toBeGreaterThan(480 * 1024)
    expect(result.readBudget.consumedBytes).toBeLessThanOrEqual(512 * 1024)
    expect(result.readBudget.records.every(({ returnedBytes }) => returnedBytes <= 32 * 1024)).toBe(true)
    expect(new Set(result.readBudget.records.map(({ sessionID }) => sessionID)).size).toBe(3)
    expect(result.sessions.some(({ name }) => name === "verify")).toBe(false)
    expect(result.readBudget.records.reduce((sum, { returnedBytes }) => sum + returnedBytes, 0)).toBe(result.readBudget.consumedBytes)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 40_000)

for (const cooperative of [false, true]) test(cooperative ? "a six-step session can correct a rejected submission on turn five" : "trivial review uses a six-step session without skipping model work", async () => {
  const root = await mkdtemp(join(tmpdir(), "trivial-discovery-")), material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true }); await writeFile(join(material, "head/README.md"), "docs\n")
  let requests = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests++
    const body = await request.text()
    if (cooperative && requests === 4) return resultToolResponse("review_submit_discovery", '{"candidates":[{}]}')
    if (cooperative && requests === 5) return resultToolResponse("review_submit_discovery", '{"candidates":[]}')
    if (cooperative && requests === 6) {
      expect(body).not.toContain("MAXIMUM STEPS REACHED")
      return done()
    }
    return resultToolResponse("read", JSON.stringify({ path: "head/README.md", offset: 1, limit: 1 }))
  } })
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "primary" } }),
      apiKey: "trivial-test-key", timeoutMs: 20_000, cleanupGraceMs: 1_000,
      discovery: { plan: { kind: "monolithic", tier: "trivial", maxSteps: 6, reasons: ["docs"] }, snapshot, jobs: [] },
      prompts: [{ name: "discover", text: "Review the docs." }],
    })
    expect(requests).toBe(cooperative ? 6 : 5)
    if (cooperative) {
      expect(result.status).toBe("complete")
      expect(result.sessions[0]?.outputSubmissions?.records.map(({ status }) => status)).toEqual(["rejected", "accepted"])
    } else expect(result.sessions[0]).toMatchObject({ name: "discover", code: "step-budget-exhausted" })
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("one specialist cannot clear another specialist's unread page", async () => {
  const root = await mkdtemp(join(tmpdir(), "specialist-pending-page-")), material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true }); await writeFile(join(material, "head/A.java"), `${"x".repeat(2_500)}\nsecond\nthird\n`)
  const steps = new Map<string, number>(), boundaryRead = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const text = await request.text(), role = SPECIALISTS.find(({ id }) => text.includes(`ROLE_${id}`))?.id
    if (!role) return done()
    const step = steps.get(role) ?? 0; steps.set(role, step + 1)
    if (role === "boundary" && step === 1) boundaryRead.resolve()
    if (step === 0 && role !== "contract") {
      if (role === "logic") await boundaryRead.promise
      return resultToolResponse("read", JSON.stringify({ path: "head/A.java", offset: role === "boundary" ? 1 : 2, limit: role === "boundary" ? 1 : 100 }))
    }
    if (step === (role === "contract" ? 0 : 1)) return resultToolResponse("review_submit_discovery", '{"candidates":[]}')
    return done()
  } })
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "primary" } }),
      apiKey: "pending-page-test-key", timeoutMs: 20_000, cleanupGraceMs: 1_000,
      discovery: { plan, snapshot, jobs: SPECIALISTS.map(({ id }) => ({ role: id, text: `ROLE_${id}: read and review.` })) },
      prompts: [{ name: "discover", text: "Discovery" }, { name: "verify", text: "Verification" }],
    })
    expect(result.status).toBe("complete")
    const boundary = result.submissions.find(({ name }) => name === "discover-boundary")!.sessionId
    const logic = result.submissions.find(({ name }) => name === "discover-logic")!.sessionId
    expect(result.readBudget.records.find(({ sessionID }) => sessionID === boundary)).toMatchObject({ pending: true, truncationKind: "line-limit" })
    expect(result.readBudget.records.find(({ sessionID }) => sessionID === logic)?.pending).toBe(false)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("no completed specialist cannot become an empty verified checkpoint", async () => {
  const root = await mkdtemp(join(tmpdir(), "specialist-all-invalid-")), material = join(root, "material")
  await mkdir(material)
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: done })
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "primary" } }),
      apiKey: "all-invalid-key", timeoutMs: 20_000, cleanupGraceMs: 1_000,
      discovery: { plan, snapshot, jobs: SPECIALISTS.map(({ id }) => ({ role: id, text: `ROLE_${id}: submit discovery.` })) },
      prompts: [{ name: "discover", text: "Discovery" }, { name: "verify", text: "Verification" }],
    })
    expect(result.status).toBe("failed")
    if (result.status !== "complete") expect(result.code).toBe("model-format")
    expect(result.sessions.some(({ name }) => name === "verify")).toBe(false)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("three concurrent specialists share a breaker and denied retries never reach the provider", async () => {
  const root = await mkdtemp(join(tmpdir(), "specialist-breaker-")), material = join(root, "material")
  await mkdir(material)
  let requests = 0
  const allStarted = Promise.withResolvers<void>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    if (++requests === 3) allStarted.resolve()
    await allStarted.promise
    return Response.json({ error: { message: "temporary server error" } }, { status: 503 })
  } })
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "primary" } }),
      apiKey: "shared-breaker-test-key", timeoutMs: 15_000, cleanupGraceMs: 1_000,
      discovery: { plan, snapshot, jobs: SPECIALISTS.map(({ id }) => ({ role: id, text: `ROLE_${id}: review the snapshot.` })) },
      prompts: [{ name: "discover", text: "Discovery" }, { name: "verify", text: "Verification" }],
    })
    expect(requests).toBe(3)
    expect(result.requests.records).toHaveLength(3)
    expect(result.breakerEvents?.filter(({ kind }) => kind === "failure")).toHaveLength(3)
    expect(result.breakerEvents?.filter(({ kind }) => kind === "opened")).toHaveLength(1)
    expect(result.breakerEvents?.filter(({ kind }) => kind === "denied")).toHaveLength(3)
    expect(result.sessions.every((session) => session.status !== "complete" && session.code === "breaker-open")).toBe(true)
    expect(result.status).not.toBe("complete")
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 20_000)
