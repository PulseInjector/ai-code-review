import { knownUsage } from "../fixtures/usage"
import { resolveModelRouting } from "../model-routing"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { runIsolatedWorker } from "./worker-process"
import { deadlineClock } from "../budget"
import { runtimeFailure, workerProgressSchema, type RuntimeResult } from "./contracts"
import type { CodeReference } from "../contracts"
import { resultToolResponse, resultToolsResponse } from "./test-provider"
import { SPECIALISTS, specialistSessionName } from "../orchestration"

function modelResponse(text: string) {
  const chunk = (delta: { content?: string }, finishReason: string | null) => `data: ${JSON.stringify({
    id: "test-turn", object: "chat.completion.chunk", created: 0, model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
  return new Response(chunk({ content: text }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

const workerPath = join(import.meta.dir, "worker.ts")

test("an isolated model worker uses the operator's HTTP proxy", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-proxy-"))
  const material = join(root, "material")
  const requests: string[] = []
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push(request.url)
    return requests.length === 1
      ? resultToolResponse("review_submit_discovery", '{"candidates":[]}')
      : modelResponse("Done")
  } })
  try {
    await mkdir(material)
    const options = {
      runDirectory: root, materialDirectory: material, apiKey: "proxy-test-key", timeoutMs: 8_000, cleanupGraceMs: 500,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: "http://review-model.invalid/v1", REVIEW_MODEL_ID: "test-model" } }),
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [], includedFiles: [] },
      prompts: [{ name: "discover", text: "Discover through the configured proxy." }],
    }
    const proxyUrl = `http://127.0.0.1:${proxy.port}`
    const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
      import { runIsolatedWorker } from ${JSON.stringify(join(import.meta.dir, "worker-process.ts"))};
      console.log(JSON.stringify(await runIsolatedWorker(${JSON.stringify(options)})));
    `], { stdout: "pipe", stderr: "pipe", env: {
      ...process.env, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl,
      HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl,
      ALL_PROXY: proxyUrl, all_proxy: proxyUrl,
      NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
    } })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect(stderr).toBe("")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ status: "complete", cleanup: { hostClosed: true, forced: false } })
    expect(requests).toEqual([
      "http://review-model.invalid/v1/chat/completions",
      "http://review-model.invalid/v1/chat/completions",
    ])
  } finally {
    await proxy.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

for (const scenario of ["malformed", "overlong-excerpt", "two-rejections", "excerpt", "path", "conflict", "duplicate", "wrong-phase", "prose-only", "truncated", "required-choice", "step-cap", "step-submit", "late-invalid", "content-filter"] as const) {
  test(`structured review submission handles ${scenario} without weakening evidence validation`, async () => {
    const root = await mkdtemp(join(tmpdir(), "review-submission-case-"))
    const material = join(root, "material")
    const reference = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } satisfies CodeReference
    const valid = { candidates: [{ id: "C-1", changeLocation: reference, trigger: "trigger", consequence: "consequence", rootCause: "cause", citations: [reference] }] }
    const json = JSON.stringify(valid)
    const requests: string[] = []
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      requests.push(await request.text())
      const index = requests.length
      const choice = z.object({ tool_choice: z.string().optional() }).parse(JSON.parse(requests.at(-1)!)).tool_choice
      if (scenario === "required-choice" && choice !== "required") return modelResponse("Done")
      if (scenario === "step-cap") return choice === "none" ? modelResponse("Step limit reached") : resultToolResponse("read", JSON.stringify({ path: "head/change.txt" }))
      if (scenario === "step-submit") {
        const { messages } = JSON.parse(requests.at(-1)!) as { messages: { role: string }[] }
        if (messages.at(-1)?.role === "assistant") return Response.json({ error: { message: "assistant-prefill rejected" } }, { status: 400 })
        if (choice === "none") return modelResponse("Done")
        if (index === 1) return resultToolsResponse([1, 2, 3].map((offset) => ({ name: "read", arguments: JSON.stringify({ path: "head/change.txt", offset }) })))
        if (index >= 12 && index <= 14) return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [{ ...valid.candidates[0], changeLocation: { ...reference, excerpt: "bad" } }] }))
        if (index === 15) return resultToolResponse("review_submit_discovery", JSON.stringify(valid))
        return resultToolResponse("read", JSON.stringify({ path: "head/change.txt" }))
      }
      if (scenario === "prose-only") return modelResponse(json)
      if (scenario === "wrong-phase" && index === 1) return resultToolResponse("review_submit_verification", '{"verifications":[]}')
      if ((scenario === "malformed" && index === 1) || (scenario === "two-rejections" && index === 2)) return resultToolResponse("review_submit_discovery", json + "]}")
      if (["overlong-excerpt", "two-rejections"].includes(scenario) && index === 1) {
        return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [{ ...valid.candidates[0], citations: [{ ...reference, excerpt: "x".repeat(501) }] }] }))
      }
      if ((scenario === "excerpt" || scenario === "path") && index === 1) {
        const bad = { ...reference, ...(scenario === "excerpt" ? { excerpt: "invented" } : { path: "head/change.txt" }) }
        return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [{ ...valid.candidates[0], citations: [bad] }] }))
      }
      if (scenario === "late-invalid" && index === 2) return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [{ ...valid.candidates[0], citations: [{ ...reference, excerpt: "invalid after acceptance" }] }] }))
      if (scenario === "content-filter" && index === 2) {
        const response = modelResponse("Filtered")
        return new Response((await response.text()).replace('"finish_reason":"stop"', '"finish_reason":"content_filter"'), { headers: response.headers })
      }
      if (scenario === "truncated" && index === 2) {
        const response = modelResponse("Incomplete acknowledgement")
        return new Response((await response.text()).replace('"finish_reason":"stop"', '"finish_reason":"length"'), { headers: response.headers })
      }
      if (index === 1 || (index === 2 && ["malformed", "overlong-excerpt", "excerpt", "path", "duplicate", "conflict"].includes(scenario)) || scenario === "two-rejections" && index === 3) {
        return resultToolResponse("review_submit_discovery", scenario === "conflict" && index === 2 ? '{"candidates":[]}' : json)
      }
      return modelResponse("Done. ]}")
    } })
    try {
      await mkdir(join(material, "head"), { recursive: true })
      await writeFile(join(material, "head/change.txt"), "change\n")
      const result = await runIsolatedWorker({
        runDirectory: root, materialDirectory: material, apiKey: "submission-test-key",
        routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
        phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [reference.path], includedFiles: [{ side: reference.side, path: reference.path }] },
        prompts: [{ name: "discover", text: "Discover the change through the result tool." },
          ...(scenario === "step-cap" ? [{ name: "verify", text: "Verify the candidates." }] : [])],
      })
      const phase = result.sessions[0]
      if (["conflict", "wrong-phase", "prose-only", "truncated", "step-cap", "late-invalid", "content-filter"].includes(scenario)) {
        expect(result.status).toBe("failed")
        expect(phase?.status).toBe("failed")
        expect(phase).not.toHaveProperty("text")
      } else {
        expect(result.status).toBe("complete")
        if (phase?.status !== "complete") throw new Error("expected complete discovery")
        expect(JSON.parse(phase.text)).toEqual(valid)
        const submissionStates = scenario === "duplicate" ? ["accepted", "accepted"] : scenario === "required-choice" ? ["accepted"] :
          [...Array(scenario === "step-submit" ? 3 : scenario === "two-rejections" ? 2 : 1).fill("rejected"), "accepted"]
        expect(phase.outputSubmissions?.records.map(record => record.status)).toEqual(submissionStates)
        if (!["step-submit", "overlong-excerpt", "two-rejections"].includes(scenario)) expect(requests[1]).toContain(scenario === "malformed" ? "could not be parsed as JSON" : scenario === "excerpt" ? "excerpt does not match" : scenario === "path" ? "citation absent-source" : "accepted")
        if (["malformed", "overlong-excerpt", "two-rejections"].includes(scenario)) {
          const rejections = scenario === "two-rejections" ? 2 : 1
          expect(phase.reviewTrace).toMatchObject({ firstSubmissionRound: 1, toolRounds: rejections + 1, submissionRejections: rejections })
          expect(requests[1]).toContain("Submission/correction turns remaining: 14")
        }
        expect(z.object({ tool_choice: z.string() }).parse(JSON.parse(requests.at(-1)!)).tool_choice).toBe("none")
      }
      expect(result.requests.records).toHaveLength(requests.length)
      expect(result.requests.records.every((record) => record.status === 200 && record.outcome === "response")).toBe(true)
      expect(z.object({ tool_choice: z.string() }).parse(JSON.parse(requests[0]!)).tool_choice).toBe("required")
      if (scenario === "step-cap") {
        expect(result).toMatchObject({ code: "step-budget-exhausted", acceptedOutputs: [], sessions: [{ name: "discover", code: "step-budget-exhausted" }] })
        expect(requests).toHaveLength(15)
        expect(requests.some((body) => body.includes("MAXIMUM STEPS REACHED"))).toBe(false)
      }
      if (scenario === "step-submit") {
        const decoded = requests.map((body) => JSON.parse(body) as { messages: { role: string }[]; tools: { function: { name: string } }[] })
        expect(requests[2]).not.toContain("Evidence checkpoint")
        expect(requests[3]).toContain("Evidence checkpoint")
        expect(decoded[10]?.tools.map(({ function: fn }) => fn.name)).toContain("read")
        for (const request of decoded.slice(11, 15)) expect(request.tools.map(({ function: fn }) => fn.name)).toEqual(["review_submit_discovery"])
        expect(decoded.at(-1)?.messages.at(-1)?.role).toBe("user")
        expect(requests.at(-1)).not.toContain("MAXIMUM STEPS REACHED")
        expect(phase?.reviewTrace).toMatchObject({ firstSubmissionRound: 12, toolRounds: 15, submissionRejections: 3, narrowingReason: "step-budget" })
        expect(result.acceptedOutputs).toHaveLength(1)
      }
      expect(result.cleanup).toEqual({ hostClosed: true, forced: false })
    } finally {
      await server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  }, 15_000)
}

test("time pressure narrows an SDK discovery session before the first tool round", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-submission-time-pressure-")), material = join(root, "material")
  const requests: { tools?: { function: { name: string } }[]; tool_choice?: string }[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as typeof requests[number]
    requests.push(body)
    return body.tool_choice === "none" ? modelResponse("Done") : resultToolResponse("review_submit_discovery", '{"candidates":[]}')
  } })
  const started = Date.now()
  try {
    await mkdir(material)
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "loopback-test-key",
      routing: resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: "http://127.0.0.1:" + server.port + "/v1", REVIEW_MODEL_ID: "test-model" } }),
      phaseDeadlines: { prepareInitEpochMs: started + 5_000, discoveryEpochMs: started + 16_000, analysisStopEpochMs: started + 17_000,
        workerKillEpochMs: started + 18_000, finalEpochMs: started + 19_000,
        requestLimits: { requestMs: 16_000, batchMs: 16_000, batchAdmissionMs: 1_000, sendAdmissionMs: 10_000 } },
      prompts: [{ name: "discover", text: "Review the snapshot." }],
    })
    expect(result.status).toBe("complete")
    expect(requests[0]?.tools?.map(({ function: tool }) => tool.name)).toEqual(["review_submit_discovery"])
    expect(result.sessions[0]?.reviewTrace).toMatchObject({ firstSubmissionRound: 1, toolRounds: 1, submitOnlyTriggered: true, checkpointTriggered: false, narrowingReason: "time-pressure" })
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 22_000)

test("validated empty discovery skips all verify sessions and requests, using schema arguments instead of malformed prose", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-structured-output-"))
  const material = join(root, "material")
  const calls = { discover: 0, verify: 0 }
  const toolNames: string[] = []
  const requestSchema = z.looseObject({ tools: z.array(z.looseObject({
    function: z.looseObject({ name: z.string(), parameters: z.looseObject({ properties: z.record(z.string(), z.unknown()).optional() }) }),
  })).optional() })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const raw = await request.text()
    const phase = raw.includes("Verify structured result") ? "verify" : "discover"
    const property = phase === "discover" ? "candidates" : "verifications"
    const body = requestSchema.parse(JSON.parse(raw))
    const tool = body.tools?.find((tool) => property in (tool.function.parameters.properties ?? {}))
    calls[phase]++
    if (!tool || calls[phase] > 1) return modelResponse(`{"${property}":[]}]} `)
    toolNames.push(tool.function.name)
    const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({
      id: "structured-result", object: "chat.completion.chunk", created: 0, model: "test-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
    return new Response(chunk({ tool_calls: [{ index: 0, id: `submit-${phase}`, type: "function", function: {
      name: tool.function.name, arguments: JSON.stringify({ [property]: [] }),
    } }] }, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  } })
  try {
    await mkdir(material)
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material, apiKey: "structured-test-key",
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [], includedFiles: [] },
      prompts: [{ name: "discover", text: "Discover structured result" }, { name: "verify", text: "Verify structured result" }],
    })
    expect(result).toMatchObject({ status: "complete", cleanup: { hostClosed: true, forced: false }, sessions: [
      { name: "discover", status: "complete", text: '{"candidates":[]}' },
    ] })
    expect(result.sessions.map(({ name }) => name)).toEqual(["discover"])
    expect(calls).toEqual({ discover: 2, verify: 0 })
    expect(toolNames).toEqual(["review_submit_discovery"])
    expect(result.usage).toEqual(result.sessions[0]!.usage)
    expect(result.requests.records).toHaveLength(calls.discover)
    expect(result.requests.records.every((request) => request.phase === "discovery" && request.sessionId === result.sessions[0]!.sessionID)).toBe(true)
    expect(result.requests.records.every((request) => request.kind === "primary")).toBe(true)
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

test("nonempty discovery still verifies every candidate in ordinary four-item batches", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-nonempty-batches-"))
  const material = join(root, "material")
  const reference = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } satisfies CodeReference
  const candidates = Array.from({ length: 5 }, (_, index) => ({ id: `C-${index + 1}`, changeLocation: reference,
    trigger: "trigger", consequence: "consequence", rootCause: `cause ${index}`, citations: [reference] }))
  const submitted = new Set<string>()
  const requests: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const raw = await request.text()
    const phase = raw.includes("Verification phase") ? raw.includes('C-5') ? "verify-1" : "verify" : "discover"
    requests.push(phase)
    if (submitted.has(phase)) return modelResponse("Done")
    submitted.add(phase)
    const batch = phase === "verify-1" ? candidates.slice(4) : candidates.slice(0, 4)
    return phase === "discover" ? resultToolResponse("review_submit_discovery", JSON.stringify({ candidates }))
      : resultToolResponse("review_submit_verification", JSON.stringify({ verifications: batch.map(({ id }) => ({ candidateId: id,
        decision: "reject", reason: "source rules out the trigger", evidence: [reference] })) }))
  } })
  try {
    await mkdir(join(material, "head"), { recursive: true })
    await writeFile(join(material, "head/change.txt"), "change\n")
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material, apiKey: "nonempty-batch-key",
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [reference.path], includedFiles: [{ side: reference.side, path: reference.path }] },
      prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase: {{PREVIOUS_PHASE_OUTPUT}}" }],
    })
    expect(result.status).toBe("complete")
    expect(result.sessions.map(({ name, status }) => [name, status])).toEqual([["discover", "complete"], ["verify", "complete"], ["verify-1", "complete"]])
    expect(requests).toEqual(["discover", "discover", "verify", "verify", "verify-1", "verify-1"])
    expect(result.requests.records.filter(({ phase }) => phase === "verification")).toHaveLength(4)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 20_000)

for (const scenario of ["failed", "malformed"] as const) {
  test(`${scenario} discovery never short-circuits to complete or starts verification`, async () => {
    const root = await mkdtemp(join(tmpdir(), "review-empty-invalid-"))
    const material = join(root, "material")
    const requests: string[] = []
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const raw = await request.text()
      requests.push(raw.includes("Verification phase") ? "verify" : "discover")
      if (scenario === "failed") return Response.json({ error: { message: "invalid key", type: "authentication_error" } }, { status: 401 })
      return requests.length === 1 ? resultToolResponse("review_submit_discovery", '{"candidates":{}}') : modelResponse("Done")
    } })
    try {
      await mkdir(material)
      const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "invalid-discovery-key",
        routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
        phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [], includedFiles: [] },
        prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase" }],
      })
      expect(result.status).toBe("failed")
      expect(result.sessions.map(({ name, status }) => [name, status])).toEqual([["discover", "failed"]])
      expect(requests.length).toBeGreaterThan(0)
      expect(requests.every((phase) => phase === "discover")).toBe(true)
    } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
  }, 15_000)
}

test("a stalled model worker exits within the parent deadline and retains unknown usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-timeout-"))
  const material = join(root, "material")
  await mkdir(material)
  let requests = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    requests++
    return new Promise<Response>(() => {})
  } })
  try {
    const started = Date.now()
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "stalled" } }),
      apiKey: "timeout-sentinel-key", timeoutMs: 8_000, cleanupGraceMs: 500,
      // The explicit plan leaves the two-second model admission minimum room inside the analysis
      // window, so the stalled request really reaches the provider before the deadline fires.
      phaseDeadlines: {
        prepareInitEpochMs: started + 4_000,
        discoveryEpochMs: null,
        analysisStopEpochMs: started + 6_000,
        workerKillEpochMs: started + 7_000,
        finalEpochMs: started + 8_000,
      },
      prompts: [{ name: "smoke", text: "Reply OK." }],
    })
    expect(requests).toBeGreaterThan(0)
    expect(result.status).toBe("timeout")
    if (result.status === "complete") throw new Error("expected a timeout result")
    expect(result.code).toBe("verification-timeout")
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result.usage.kind).toBe("unknown")
    // Neither the settled result nor the worker's progress records ever carry the model key.
    const saved = await readFile(join(root, "runtime/result.json"), "utf8")
    expect(saved).not.toContain("timeout-sentinel-key")
    expect(JSON.parse(saved).usage.kind).toBe("unknown")
    const progress = await readFile(join(root, "runtime/result.json.progress.json"), "utf8")
    expect(progress).not.toContain("timeout-sentinel-key")
    const { pid } = z.object({ pid: z.int().positive() }).parse(JSON.parse(await readFile(join(root, "runtime/process.json"), "utf8")))
    expect(() => process.kill(-pid, 0)).toThrow()
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

function runningRecord(result: RuntimeResult) {
  if (result.status === "complete") { const { status: _status, ...record } = result; return { kind: "running", record } }
  const { status: _status, code: _code, error: _error, ...record } = result
  return { kind: "running", record }
}

test.each(["specialists", "verify-session", "verify-submission"] as const)("settled discovery via %s retains a verification timeout without a terminal record", async (settledBy) => {
  const root = await mkdtemp(join(tmpdir(), "review-settled-discovery-"))
  const started = Date.now()
  let now = started
  const timers = new Map<() => void, number>()
  const clock = { now: () => now, schedule(ms: number, callback: () => void) {
    timers.set(callback, now + ms)
    return () => { timers.delete(callback) }
  } }
  const advanceTo = (offset: number) => {
    now = started + offset
    for (const [callback, deadline] of [...timers].sort((a, b) => a[1] - b[1])) {
      if (deadline <= now && timers.delete(callback)) callback()
    }
  }
  const material = join(root, "material"), script = join(root, "worker.ts"), ready = join(root, "ready")
  const phaseDeadlines = { prepareInitEpochMs: started + 60_000, discoveryEpochMs: started + 150_000, analysisStopEpochMs: started + 570_000, workerKillEpochMs: started + 590_000, finalEpochMs: started + 600_000 }
  const progress: RuntimeResult = { ...runtimeFailure("in progress"), phaseDeadlines,
    sessions: (settledBy === "specialists" ? SPECIALISTS.map(({ id }) => specialistSessionName(id)) : settledBy === "verify-session" ? ["verify-0"] : []).map((name) => ({ name, status: "complete", text: "{}", usage: knownUsage(1, 1) })),
    submissions: settledBy === "verify-submission" ? [{ name: "verify", sessionId: "verify-session", submission: { kind: "not-submitted" } }] : [],
  }
  let pending: ReturnType<typeof runIsolatedWorker> | undefined
  try {
    await mkdir(material)
    await writeFile(script, `
import { writeFileSync } from "node:fs"
process.on("SIGINT", () => {})
process.on("SIGUSR2", () => {})
writeFileSync(process.argv[3] + ".progress.json", ${JSON.stringify(JSON.stringify(runningRecord(progress)))})
writeFileSync(${JSON.stringify(ready)}, "ready")
setInterval(() => {}, 1_000)
`)
    pending = runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "settled-discovery-test-key", phaseDeadlines,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "hung" } }),
      discovery: { plan: { kind: "specialists", tier: "full", roles: SPECIALISTS.map(({ id }) => id), maxStepsPerRole: 16, reasons: ["test"] },
        snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) },
        jobs: SPECIALISTS.map(({ id }) => ({ role: id, text: "Discover" })) },
      prompts: [{ name: "discover", text: "Discover" }, { name: "verify", text: "Verify" }],
    }, { workerPath: script, clock })
    for (let attempt = 0; attempt < 80 && !await Bun.file(ready).exists(); attempt++) await Bun.sleep(25)
    expect(await Bun.file(ready).exists()).toBe(true)
    advanceTo(30_000)
    for (let attempt = 0; attempt < 80 && ![...timers.values()].includes(now + 250); attempt++) await Bun.sleep(25)
    expect([...timers.values()]).toContain(now + 250)
    expect([...timers.values()]).not.toContain(phaseDeadlines.discoveryEpochMs)
    advanceTo(570_000)
    advanceTo(590_000)
    expect(await pending).toMatchObject({ status: "timeout", code: "verification-timeout", cleanup: { forced: true }, sessions: progress.sessions })
  } finally {
    advanceTo(590_000)
    await pending?.catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)

for (const conflictingFinal of [false, true]) {
  test(`forced cleanup preserves a recorded verification failure ${conflictingFinal ? "over a newer timeout result" : "without a final result"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "review-hung-terminal-"))
    const material = join(root, "material")
    const script = join(root, "worker.ts")
    const started = Date.now()
    const phaseDeadlines = { prepareInitEpochMs: started + 900, discoveryEpochMs: null, analysisStopEpochMs: started + 1_000, workerKillEpochMs: started + 1_300, finalEpochMs: started + 3_000 }
    const usage = knownUsage(11, 7)
    const progress = {
      ...runtimeFailure("runtime is in progress", "interrupted", false, "run-interrupted"),
      checkpointSequence: 4, usage, phaseDeadlines,
      sessions: [
        { name: "discover", status: "complete", text: '{"candidates":[]}', usage },
        { name: "verify", status: "failed", code: "model-auth", error: "invalid model key", usage },
      ],
    } satisfies RuntimeResult
    const final = { ...runtimeFailure("late timeout", "timeout", false, "verification-timeout"), checkpointSequence: 5, phaseDeadlines }
    try {
      await mkdir(material)
      await writeFile(script, `
import { writeFileSync } from "node:fs"
process.on("SIGINT", () => {})
writeFileSync(process.argv[3] + ".progress.json", ${JSON.stringify(JSON.stringify(runningRecord(progress)))})
${conflictingFinal ? `writeFileSync(process.argv[3], ${JSON.stringify(JSON.stringify(final))})` : ""}
setInterval(() => {}, 1_000)
`)
      const result = await runIsolatedWorker({
        runDirectory: root, materialDirectory: material, apiKey: "test-key", phaseDeadlines,
        routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "hung" } }),
        prompts: [{ name: "discover", text: "Discover" }, { name: "verify", text: "Verify" }],
      }, { workerPath: script, clock: deadlineClock })
      expect(result).toMatchObject({
        status: "failed", code: "model-auth", error: "invalid model key", sessions: progress.sessions,
        cleanup: { forced: true, hostClosed: false }, usage: { kind: "unknown" },
      })
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 5_000)
}

test("an SDK discovery response completed after its deadline never starts verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-late-discovery-"))
  const material = join(root, "material")
  const jump = join(root, "advance-clock")
  const requests: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.text()
    const verifying = body.includes("Verification phase")
    requests.push(verifying ? "verify" : "discover")
    if (!verifying) await writeFile(jump, "")
    return resultToolResponse(verifying ? "review_submit_verification" : "review_submit_discovery", verifying ? '{"verifications":[]}' : '{"candidates":[]}')
  } })
  try {
    await mkdir(material)
    const script = join(root, "clock-worker.ts")
    await writeFile(script, `
import { existsSync } from "node:fs"
const realNow = Date.now
Date.now = () => realNow() + (existsSync(${JSON.stringify(jump)}) ? 301_000 : 0)
await import(${JSON.stringify(workerPath)})
`)
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material, apiKey: "late-model-key",
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
      prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase" }],
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [], includedFiles: [] },
    }, { workerPath: script, clock: deadlineClock })
    expect(requests).toEqual(["discover"])
    expect(result).toMatchObject({ status: "timeout", code: "discovery-timeout", sessions: [{ name: "discover", status: "timeout" }] })
    expect(result.sessions.some((session) => "text" in session)).toBe(false)
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

for (const [phase, late] of [["discover", true], ["verify", true], ["verify", false]] as const) {
  test(late ? `late ${phase} citation validation does not publish the phase text` : "on-time verification survives a stale discovery signal", async () => {
    const root = await mkdtemp(join(tmpdir(), "review-late-validation-"))
    const material = join(root, "material")
    const head = join(material, "head")
    const evidencePath = join(head, "evidence.txt")
    const ready = join(root, "validation-started")
    const release = join(root, "release-validation")
    const jump = join(root, "advance-clock")
    const script = join(root, "clock-worker.ts")
    const started = Date.now()
    const phaseDeadlines = { prepareInitEpochMs: started + 5_000, discoveryEpochMs: null, analysisStopEpochMs: started + 10_000, workerKillEpochMs: started + 11_000, finalEpochMs: started + 12_000 }
    const location = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } as const
    const evidence = { ...location, path: "evidence.txt", excerpt: "evidence" }
    const discovery = JSON.stringify({ candidates: [{ id: "C-1", changeLocation: location, trigger: "trigger", consequence: "consequence", rootCause: "cause", citations: [phase === "discover" ? evidence : location] }] })
    const verification = JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "keep", reason: "reason", evidence: [evidence] }] })
    const requests: string[] = []
    const writers: Bun.Subprocess[] = []
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const verifying = (await request.text()).includes("Verification phase")
      const active = verifying ? "verify" : "discover"
      requests.push(active)
      if (active === phase && writers.length === 0) {
        // The isolated snapshot was already checked. The writer can open the FIFO only once
        // real citation validation opens its reader.
        expect(Bun.spawnSync(["mkfifo", evidencePath]).exitCode).toBe(0)
        writers.push(Bun.spawn([process.execPath, "-e", `
import { closeSync, existsSync, openSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
const fd = openSync(${JSON.stringify(evidencePath)}, "w")
writeFileSync(${JSON.stringify(ready)}, "")
while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10)
writeSync(fd, "evidence\\n")
unlinkSync(${JSON.stringify(evidencePath)})
writeFileSync(${JSON.stringify(evidencePath)}, "evidence\\n")
closeSync(fd)
`], { stdout: "ignore", stderr: "ignore" }))
      }
      return requests.filter((name) => name === active).length === 1
        ? resultToolResponse(verifying ? "review_submit_verification" : "review_submit_discovery", verifying ? verification : discovery)
        : modelResponse("Done")
    } })
    let pending: Promise<RuntimeResult> | undefined
    try {
      await mkdir(head, { recursive: true })
      await writeFile(join(head, location.path), "change\n")
      await writeFile(script, `
import { existsSync } from "node:fs"
const realNow = Date.now
Date.now = () => realNow() + (existsSync(${JSON.stringify(jump)}) ? 12_000 : 0)
await import(${JSON.stringify(workerPath)})
`)
      pending = runIsolatedWorker({
        runDirectory: root, materialDirectory: material, apiKey: "late-validation-key", phaseDeadlines,
        routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
        prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase" }],
        phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [location.path], includedFiles: [location, evidence].map(({ side, path }) => ({ side, path })) },
      }, { workerPath: script, clock: deadlineClock })
      for (let attempt = 0; attempt < 350 && !await Bun.file(ready).exists(); attempt++) await Bun.sleep(20)
      expect(await Bun.file(ready).exists()).toBe(true)
      const progress = workerProgressSchema.parse(JSON.parse(await readFile(join(root, "runtime/result.json.progress.json"), "utf8")))
      expect(progress.kind).toBe("running")
      expect(progress.record.sessions.map(({ name }) => name)).toEqual(phase === "discover" ? [] : ["discover"])
      if (late) await writeFile(jump, "")
      else {
        const { pid } = z.object({ pid: z.int().positive() }).parse(JSON.parse(await readFile(join(root, "runtime/process.json"), "utf8")))
        process.kill(pid, "SIGUSR2")
      }
      await writeFile(release, "")
      const result = await pending
      if (late) {
        expect(result).toMatchObject({ status: "timeout", code: phase === "discover" ? "discovery-timeout" : "verification-timeout" })
        const unsettled = result.sessions.at(-1)
        expect(unsettled).toMatchObject({ name: phase, status: "timeout" })
        expect(unsettled).not.toHaveProperty("text")
      } else {
        expect(result).toMatchObject({ status: "complete", cleanup: { hostClosed: true, forced: false } })
        const verified = result.sessions.at(-1)
        expect(verified).toMatchObject({ name: "verify", status: "complete" })
        if (verified?.status !== "complete") throw new Error("expected completed verification")
        expect(JSON.parse(verified.text)).toEqual(JSON.parse(verification))
      }
      expect(requests).toEqual(phase === "discover" ? ["discover"] : late ? ["discover", "discover", "verify"] : ["discover", "discover", "verify", "verify"])
    } finally {
      for (const writer of writers) writer.kill("SIGKILL")
      await Promise.all(writers.map(({ exited }) => exited))
      await pending?.catch(() => undefined)
      await server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  }, 15_000)
}

test("a rejected model citation keeps its bounded raw phase output for replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-invalid-citation-output-"))
  const material = join(root, "material")
  const changed = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } satisfies CodeReference
  const baseline = { ...changed, side: "merge-base", excerpt: "before" } satisfies CodeReference
  const discovery = JSON.stringify({ candidates: [{
    id: "C-1", changeLocation: changed, trigger: "trigger", consequence: "consequence", rootCause: "cause", citations: [changed],
  }] })
  const rejected = JSON.stringify({ verifications: [{
    candidateId: "C-1", decision: "keep", reason: "The caller iterates the result.",
    evidence: [{ ...changed, path: "head/change.txt" }],
  }] })
  const submitted = new Set<string>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const prompt = await request.text()
    const phase = prompt.includes("Verify this candidate") ? "verify" : "discover"
    if (submitted.has(phase)) return modelResponse("Done")
    submitted.add(phase)
    return resultToolResponse(phase === "verify" ? "review_submit_verification" : "review_submit_discovery", phase === "verify" ? rejected : discovery)
  } })
  try {
    await mkdir(join(material, "head"), { recursive: true })
    await mkdir(join(material, "merge-base"), { recursive: true })
    await writeFile(join(material, "head/change.txt"), "change\n")
    await writeFile(join(material, "merge-base/change.txt"), "before\n")
    const started = Date.now()
    const result = await runIsolatedWorker({
      runDirectory: root, materialDirectory: material, apiKey: "invalid-citation-test-key",
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
      phaseDeadlines: {
        prepareInitEpochMs: started + 5_000, discoveryEpochMs: null, analysisStopEpochMs: started + 20_000,
        workerKillEpochMs: started + 25_000, finalEpochMs: started + 26_000,
      },
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [changed.path], includedFiles: [changed, baseline].map(({ side, path }) => ({ side, path })) },
      prompts: [{ name: "discover", text: "Discover this change." }, { name: "verify", text: "Verify this candidate." }],
    }, { workerPath, clock: deadlineClock })
    expect(result).toMatchObject({ status: "failed", code: "citation-invalid", sessions: [
      { name: "discover", status: "complete" }, { name: "verify", status: "failed", rawText: rejected },
    ] })
    const saved = z.object({ sessions: z.array(z.object({ rawText: z.string().optional() })) })
      .parse(JSON.parse(await readFile(join(root, "runtime/result.json"), "utf8")))
    expect(saved.sessions[1]?.rawText).toBe(rejected)
    expect(JSON.stringify(saved)).not.toContain("invalid-citation-test-key")
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

// The installed SDK runs its model server in-process, so a stalled worker spawns no descendant of
// its own. The group-kill guarantee the parent relies on still has to cover any descendant a
// future SDK or plugin spawns, so this drive hangs a real detached leader with one hung child that
// ignores every catchable signal, and proves the parent's negative-pid kill ends the whole group.
const hungTreeChild = "process.on('SIGINT', () => {}); process.on('SIGUSR2', () => {}); setInterval(() => {}, 1_000);"
test("the production supervisor kills a hung worker group at its exact kill deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-group-kill-"))
  const started = Date.now()
  let now = started
  const timers = new Map<() => void, number>()
  const clock = {
    now: () => now,
    schedule(ms: number, callback: () => void) {
      timers.set(callback, now + ms)
      return () => { timers.delete(callback) }
    },
  }
  const advanceTo = (offset: number) => {
    now = started + offset
    for (const [callback, deadline] of [...timers].sort((a, b) => a[1] - b[1])) {
      if (deadline <= now && timers.delete(callback)) callback()
    }
  }
  let pending: ReturnType<typeof runIsolatedWorker> | undefined
  try {
    const script = join(root, "hung-tree.ts")
    const reportPath = join(root, "hung-tree.json")
    const signalPath = join(root, "interrupted")
    const discoverySignalPath = join(root, "discovery-interrupted")
    const material = join(root, "material")
    const phaseDeadlines = { prepareInitEpochMs: started + 60_000, discoveryEpochMs: null, analysisStopEpochMs: started + 570_000, workerKillEpochMs: started + 590_000, finalEpochMs: started + 600_000 }
    const progress = { ...runtimeFailure("in progress", "interrupted", false, "run-interrupted"), phaseDeadlines: { ...phaseDeadlines, discoveryEpochMs: started + 150_000 } }
    await mkdir(material)
    await writeFile(script, `
const { writeFileSync } = require("node:fs")
process.on("SIGINT", () => writeFileSync(${JSON.stringify(signalPath)}, "interrupted"))
process.on("SIGUSR2", () => writeFileSync(${JSON.stringify(discoverySignalPath)}, "discovery interrupted"))
const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(hungTreeChild)}], { stdout: "ignore", stderr: "ignore", stdin: "ignore" })
writeFileSync(process.argv[3] + ".progress.json", ${JSON.stringify(JSON.stringify(runningRecord(progress)))})
writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ pid: process.pid, child: child.pid }))
setInterval(() => {}, 1_000)
`, { mode: 0o600 })
    pending = runIsolatedWorker({
      runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "test", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "hung" } }),
      apiKey: "test-key", prompts: [{ name: "smoke", text: "Reply OK." }],
      phaseDeadlines,
    }, { clock, workerPath: script })
    let reported: { pid: number; child: number } | undefined
    for (let attempt = 0; attempt < 40 && reported === undefined; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      try {
        reported = z.object({ pid: z.int().positive(), child: z.int().positive() }).parse(JSON.parse(await readFile(reportPath, "utf8")))
      } catch { /* the leader has not reported its tree yet */ }
    }
    if (reported === undefined) throw new Error("the hung leader never reported its descendant")
    advanceTo(30_000)
    for (let attempt = 0; attempt < 40 && ![...timers.values()].includes(started + 150_000); attempt++) await Bun.sleep(25)
    advanceTo(149_999)
    expect(await Bun.file(discoverySignalPath).exists()).toBe(false)
    advanceTo(150_000)
    for (let attempt = 0; attempt < 40 && !await Bun.file(discoverySignalPath).exists(); attempt++) await Bun.sleep(25)
    expect(await Bun.file(discoverySignalPath).text()).toBe("discovery interrupted")
    advanceTo(569_999)
    expect(await Bun.file(signalPath).exists()).toBe(false)
    advanceTo(570_000)
    for (let attempt = 0; attempt < 40 && !await Bun.file(signalPath).exists(); attempt++) await Bun.sleep(25)
    expect(await Bun.file(signalPath).text()).toBe("interrupted")
    advanceTo(589_999)
    expect(() => process.kill(reported.pid, 0)).not.toThrow()
    expect(() => process.kill(reported.child, 0)).not.toThrow()
    advanceTo(590_000)
    const result = await pending
    expect(result).toMatchObject({ status: "timeout", cleanup: { forced: true }, usage: { kind: "unknown" } })
    for (let attempt = 0; attempt < 40; attempt++) {
      try { process.kill(-reported.pid, 0) } catch { break }
      await Bun.sleep(25)
    }
    expect(() => process.kill(reported.pid, 0)).toThrow()
    expect(() => process.kill(reported.child, 0)).toThrow()
    expect(() => process.kill(-reported.pid, 0)).toThrow()
  } finally {
    advanceTo(600_000)
    await pending?.catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

test("the installed SDK corrects a foreign root-cause match in the same verification session", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-match-correction-"))
  const material = join(root, "material")
  await mkdir(join(material, "head"), { recursive: true })
  await writeFile(join(material, "head/Service.java"), "return null;\n")
  const location = { side: "head", path: "Service.java", startLine: 1, endLine: 1, excerpt: "return null;" }
  const candidate = { id: "C-1", changeLocation: location, citations: [location], rootCause: "nullable collection", trigger: "iterate empty input", consequence: "crash" }
  const existing = `G${"a".repeat(64)}-1`
  let verifyRequests = 0
  let discovered = false
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 404 })
    const text = await request.text()
    if (!text.includes("Independent matching phase")) {
      if (discovered) return modelResponse("Done")
      discovered = true
      return resultToolResponse("review_submit_discovery", JSON.stringify({ candidates: [candidate] }))
    }
    verifyRequests++
    if (verifyRequests > 2) return modelResponse("Done")
    return resultToolResponse("review_submit_verification", JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "keep", reason: "same cause", evidence: [location],
      match: { kind: "existing", findingId: verifyRequests === 1 ? `G${"b".repeat(64)}-1` : existing, reason: "same root after move" } }] }))
  } })
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material, timeoutMs: 60_000,
      apiKey: "local-match-key", routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "match" } }),
      phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [location.path], includedFiles: [{ side: "head", path: location.path }], retainedFindingIds: [existing], matchInputComplete: true },
      prompts: [{ name: "discover", text: "Find defects." }, { name: "verify", text: "Independent matching phase. Verify the candidate and match the retained root." }],
    })
    expect(result.status).toBe("complete")
    const verification = result.sessions.find(({ name }) => name === "verify")
    expect(verification?.outputSubmissions?.records.map(({ status }) => status)).toEqual(["rejected", "accepted"])
    if (verification?.status !== "complete") throw new Error("matching did not complete")
    expect(JSON.parse(verification.text).verifications[0].match.findingId).toBe(existing)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 20_000)

for (const stalled of ["discover", "verify"] as const) {
  test(`accepted ${stalled} output survives a deadline without completing its session`, async () => {
    const root = await mkdtemp(join(tmpdir(), "accepted-deadline-")), material = join(root, "material")
    await mkdir(join(material, "head"), { recursive: true })
    await writeFile(join(material, "head/change.txt"), "change\n")
    const reference = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" } satisfies CodeReference
    const candidate = { id: "C-1", changeLocation: reference, trigger: "trigger", consequence: "effect", rootCause: "cause", citations: [reference] }
    const calls = { discover: 0, verify: 0 }
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const raw = await request.text(), phase = raw.includes("Verification phase") ? "verify" : "discover"
      calls[phase]++
      if (calls[phase] === 1) return resultToolResponse(phase === "discover" ? "review_submit_discovery" : "review_submit_verification",
        JSON.stringify(phase === "discover" ? { candidates: [candidate] } : { verifications: [{ candidateId: "C-1", decision: "reject", reason: "guarded", evidence: [reference] }] }))
      if (phase === stalled) return new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { "content-type": "text/event-stream" } })
      return modelResponse("Done")
    } })
    try {
      const started = Date.now()
      const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "deadline-test-key", timeoutMs: 10_000, cleanupGraceMs: 1_000,
        routing: resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "test-model" } }),
        phaseDeadlines: { prepareInitEpochMs: started + 3_000, discoveryEpochMs: started + 4_000, analysisStopEpochMs: started + 7_000, workerKillEpochMs: started + 9_000, finalEpochMs: started + 10_000,
          requestLimits: { requestMs: 10_000, batchMs: 10_000, sendAdmissionMs: 100, batchAdmissionMs: 100 } },
        phaseValidation: { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [reference.path], includedFiles: [{ side: "head", path: reference.path }] },
        prompts: [{ name: "discover", text: "Discovery phase" }, { name: "verify", text: "Verification phase: {{PREVIOUS_PHASE_OUTPUT}}" }],
      })
      expect(result.status).toBe("timeout")
      const phase = result.sessions.find(({ name }) => name === stalled)
      expect(phase).toMatchObject({ status: "timeout", code: stalled === "discover" ? "discovery-timeout" : "verification-timeout", salvage: { kind: "accepted", callIds: [expect.any(String)] }, usage: { kind: "unknown" } })
      expect(result.acceptedOutputs?.map(({ phase }) => phase)).toEqual(["discover", "verify"])
      expect(calls).toEqual({ discover: 2, verify: 2 })
      const progress = workerProgressSchema.parse(JSON.parse(await readFile(join(root, "runtime/result.json.progress.json"), "utf8")))
      expect(progress.record.acceptedOutputs).toHaveLength(2)
    } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
  }, 15_000)
}

test("the supervisor recovers only accepted output from an atomic progress file after a forced kill", async () => {
  const { hashText } = await import("../canonical-json")
  const root = await mkdtemp(join(tmpdir(), "supervisor-salvage-")), material = join(root, "material"), script = join(root, "worker.ts")
  await mkdir(material)
  const started = Date.now(), snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
  const prompt = "Discovery phase", promptDigest = hashText(prompt)
  const phaseDeadlines = { prepareInitEpochMs: started + 2_000, discoveryEpochMs: started + 2_500, analysisStopEpochMs: started + 3_000, workerKillEpochMs: started + 3_500, finalEpochMs: started + 4_000 }
  const reviewTrace = { promptBytes: prompt.length, toolRounds: 3, firstSubmissionRound: 2, checkpointTriggered: true,
    submitOnlyTriggered: true, submissionRejections: 1, narrowingReason: "time-pressure" as const }
  const progress = { ...runtimeFailure("in progress"), phaseDeadlines, submissions: [{ name: "discover", sessionId: "session", reviewTrace, submission: { kind: "accepted" as const, sessionId: "session", userMessageId: "u", promptDigest } }],
    acceptedOutputs: [{ sessionId: "session", promptDigest, snapshot, phase: "discover" as const, candidateIds: [], callId: "call", text: '{"candidates":[]}' }] }
  await writeFile(script, `import { writeFileSync } from "node:fs"\nprocess.on("SIGINT", () => {}); process.on("SIGUSR2", () => {});\nwriteFileSync(process.argv[3] + ".progress.json", ${JSON.stringify(JSON.stringify(runningRecord(progress)))});\nsetInterval(() => {}, 1000);\n`)
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "supervisor-salvage-key", timeoutMs: 4_000, cleanupGraceMs: 500,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "model" } }), phaseDeadlines,
      phaseValidation: { snapshot, deletedAnchors: [], changedHeadPaths: [], includedFiles: [] }, prompts: [{ name: "discover", text: prompt }],
    }, { clock: deadlineClock, workerPath: script })
    expect(result).toMatchObject({ status: "timeout", cleanup: { forced: true }, sessions: [{ status: "timeout", salvage: { kind: "accepted", callIds: ["call"] }, reviewTrace, usage: { kind: "unknown" } }] })
    expect(result.requests.records).toHaveLength(0)
  } finally { await rm(root, { recursive: true, force: true }) }
}, 8_000)

for (const scenario of ["valid", "corrupt-progress", "oversized-progress", "corrupt-output", "oversized-output", "content-filter", "auth", "quota", "invalid-request", "revoked", "settled-session", "settled-response"] as const) {
  test(`forced-kill recovery fails closed and preserves settled evidence: ${scenario}`, async () => {
    const { hashText } = await import("../canonical-json")
    const root = await mkdtemp(join(tmpdir(), "supervisor-final-evidence-")), material = join(root, "material"), script = join(root, "worker.ts"), ready = join(root, "ready")
    const started = Date.now(), snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
    let now = started
    const timers = new Map<() => void, number>()
    const clock = { now: () => now, schedule(ms: number, callback: () => void) { timers.set(callback, now + ms); return () => { timers.delete(callback) } } }
    const advance = (offset: number) => {
      now = started + offset
      for (const [callback, deadline] of [...timers].sort((a, b) => a[1] - b[1])) if (deadline <= now && timers.delete(callback)) callback()
    }
    const phaseDeadlines = { prepareInitEpochMs: started + 60_000, discoveryEpochMs: null, analysisStopEpochMs: started + 570_000, workerKillEpochMs: started + 590_000, finalEpochMs: started + 600_000 }
    const prompt = "Discovery phase", promptDigest = hashText(prompt), usage = { ...knownUsage(11, 7), cacheRead: 2, cacheWrite: 3, reasoningOutput: 5 }
    const reviewTrace = { promptBytes: prompt.length, toolRounds: 1, firstSubmissionRound: 1, checkpointTriggered: false,
      submitOnlyTriggered: false, submissionRejections: 1, narrowingReason: "none" as const }
    const progress: RuntimeResult = { ...runtimeFailure("in progress"), phaseDeadlines,
      submissions: [{ name: "discover", sessionId: "s", reviewTrace, submission: { kind: "submitting", sessionId: "s", promptDigest, baselineUserIds: [], submittedAt: "2026-12-12T00:00:00Z" } }],
      acceptedOutputs: [{ sessionId: "s", promptDigest, snapshot, phase: "discover", candidateIds: [], callId: "call", text: '{"candidates":[]}' }] }
    if (["content-filter", "auth", "quota", "invalid-request"].includes(scenario)) progress.requests.records.push({ sequence: 1, sessionId: "s", phase: "discovery", kind: "primary", attempt: 1, startedAt: "2026-12-12T00:00:00Z", finishedAt: "2026-12-12T00:00:01Z", status: 400, outcome: "unknown", failureClass: scenario === "content-filter" ? "content-filter" : scenario === "quota" ? "quota" : scenario === "auth" ? "auth" : "invalid-request" })
    if (scenario === "settled-session") progress.sessions.push({ name: "discover", sessionID: "s", status: "complete", text: '{"candidates":[]}', usage })
    if (scenario === "settled-response") progress.usage = { kind: "unknown", reason: "active request", settled: usage }
    let pending: ReturnType<typeof runIsolatedWorker> | undefined
    try {
      await mkdir(material)
      await writeFile(script, `import { writeFileSync } from "node:fs"\nprocess.on("SIGINT", () => {}); process.on("SIGUSR2", () => {});\nwriteFileSync(process.argv[3] + ".progress.json", ${JSON.stringify(JSON.stringify(runningRecord(progress)))});\nwriteFileSync(${JSON.stringify(ready)}, "ready");\nsetInterval(() => {}, 1000);\n`)
      pending = runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "forced-evidence-key", phaseDeadlines,
        routing: resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "model" } }),
        phaseValidation: { snapshot, deletedAnchors: [], changedHeadPaths: [], includedFiles: [] }, prompts: [{ name: "discover", text: prompt }],
      }, { clock, workerPath: script })
      for (let index = 0; index < 80 && !await Bun.file(ready).exists(); index++) await Bun.sleep(10)
      expect(await Bun.file(ready).exists()).toBe(true)
      advance(250)
      for (let index = 0; index < 80 && ![...timers.values()].includes(now + 250); index++) await Bun.sleep(10)
      expect([...timers.values()]).toContain(now + 250)
      const outputPath = join(root, "runtime/result.json")
      if (scenario.startsWith("corrupt") || scenario.startsWith("oversized")) await writeFile(outputPath + (scenario.endsWith("progress") ? ".progress.json" : ""), scenario.startsWith("oversized") ? "x".repeat(4 * 1024 * 1024 + 1) : "{corrupt")
      if (scenario === "revoked") await writeFile(outputPath + ".progress.json", JSON.stringify(runningRecord({ ...progress, checkpointSequence: 2, acceptedOutputs: [] })))
      advance(570_000); advance(590_000)
      const result = await pending
      expect(result.cleanup.forced).toBe(true)
      if (scenario === "valid" || scenario === "settled-response") expect(result.sessions[0]?.salvage?.kind).toBe("accepted")
      else expect(result.sessions.some(({ salvage }) => salvage?.kind === "accepted")).toBe(false)
      if (scenario === "revoked") expect(result.sessions[0]).toMatchObject({ status: "timeout", reviewTrace })
      if (scenario.startsWith("corrupt") || scenario.startsWith("oversized")) expect(result).toMatchObject({ status: "failed", code: "model-format", acceptedOutputs: [] })
      if (["content-filter", "auth", "quota", "invalid-request"].includes(scenario)) expect(result).toMatchObject({ status: "failed", code: scenario === "content-filter" ? "model-refusal" : scenario === "invalid-request" ? "model-format" : "model-auth", sessions: [{ status: "failed" }] })
      expect(result.usage.kind).toBe("unknown")
      if (result.usage.kind !== "unknown") throw new Error("forced usage must remain unknown")
      if (scenario === "settled-session" || scenario === "settled-response") expect(result.usage.settled).toMatchObject({ uncachedInput: 11, cacheRead: 2, cacheWrite: 3, visibleOutput: 7, reasoningOutput: 5 })
      else expect(result.usage.settled).toBeUndefined()
    } finally { advance(590_000); await pending?.catch(() => undefined); await rm(root, { recursive: true, force: true }) }
  })
}

test("forced-kill scopes invalid-request to the failing specialist without blocking peer salvage", async () => {
  const { hashText } = await import("../canonical-json")
  const root = await mkdtemp(join(tmpdir(), "supervisor-specialist-isolation-")), material = join(root, "material"), script = join(root, "worker.ts"), ready = join(root, "ready")
  const started = Date.now(), snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
  let now = started
  const timers = new Map<() => void, number>()
  const clock = { now: () => now, schedule(ms: number, callback: () => void) { timers.set(callback, now + ms); return () => { timers.delete(callback) } } }
  const advance = (offset: number) => {
    now = started + offset
    for (const [callback, deadline] of [...timers].sort((a, b) => a[1] - b[1])) if (deadline <= now && timers.delete(callback)) callback()
  }
  const phaseDeadlines = { prepareInitEpochMs: started + 60_000, discoveryEpochMs: null, analysisStopEpochMs: started + 570_000, workerKillEpochMs: started + 590_000, finalEpochMs: started + 600_000 }
  const prompt = "Discovery phase", promptDigest = hashText(prompt)
  const progress: RuntimeResult = { ...runtimeFailure("in progress"), phaseDeadlines,
    submissions: [
      { name: "discover-boundary", sessionId: "s-bad", submission: { kind: "submitting", sessionId: "s-bad", promptDigest, baselineUserIds: [], submittedAt: "2026-12-12T00:00:00Z" } },
      { name: "discover-logic", sessionId: "s-good", submission: { kind: "submitting", sessionId: "s-good", promptDigest, baselineUserIds: [], submittedAt: "2026-12-12T00:00:00Z" } },
    ],
    acceptedOutputs: [
      { sessionId: "s-bad", promptDigest, snapshot, phase: "discover", candidateIds: [], callId: "c1", text: '{"candidates":[]}' },
      { sessionId: "s-good", promptDigest, snapshot, phase: "discover", candidateIds: [], callId: "c2", text: '{"candidates":[]}' },
    ],
    requests: { capped: false, records: [{ sequence: 1, sessionId: "s-bad", phase: "discovery", kind: "primary", attempt: 1, startedAt: "2026-12-12T00:00:00Z", finishedAt: "2026-12-12T00:00:01Z", status: 400, outcome: "unknown", failureClass: "invalid-request" }] } }
  let pending: ReturnType<typeof runIsolatedWorker> | undefined
  try {
    await mkdir(material)
    await writeFile(script, `import { writeFileSync } from "node:fs"\nprocess.on("SIGINT", () => {}); process.on("SIGUSR2", () => {});\nwriteFileSync(process.argv[3] + ".progress.json", ${JSON.stringify(JSON.stringify(runningRecord(progress)))});\nwriteFileSync(${JSON.stringify(ready)}, "ready");\nsetInterval(() => {}, 1000);\n`)
    pending = runIsolatedWorker({ runDirectory: root, materialDirectory: material, apiKey: "specialist-isolation-key", phaseDeadlines,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "model" } }),
      phaseValidation: { snapshot, deletedAnchors: [], changedHeadPaths: [], includedFiles: [] }, prompts: [{ name: "discover", text: prompt }],
    }, { clock, workerPath: script })
    for (let index = 0; index < 80 && !await Bun.file(ready).exists(); index++) await Bun.sleep(10)
    expect(await Bun.file(ready).exists()).toBe(true)
    advance(250)
    for (let index = 0; index < 80 && ![...timers.values()].includes(now + 250); index++) await Bun.sleep(10)
    advance(570_000); advance(590_000)
    const result = await pending
    expect(result.status).toBe("timeout")
    expect(result.acceptedOutputs?.map(({ sessionId }) => sessionId)).toEqual(["s-good"])
    expect(result.sessions.find(({ name }) => name === "discover-boundary")).toMatchObject({ status: "failed", code: "model-format" })
    expect(result.sessions.find(({ name }) => name === "discover-logic")).toMatchObject({ status: "timeout", salvage: { kind: "accepted", callIds: ["c2"] } })
  } finally { advance(590_000); await pending?.catch(() => undefined); await rm(root, { recursive: true, force: true }) }
})
