import { resolveModelRouting } from "../model-routing"
import { describe, expect, test } from "bun:test"
import { applyReadBudget, clampReadLimit, createContextLimitsPlugin } from "./context-limits"
import { emptyReadBudget, defaultReadLimits, workerInputSchema } from "./contracts"
import { completedTurn, listMessages, readOnlyPermissions, recoverAcceptedPrompt, resolvePhasePrompt, runRuntime, submitPromptExactlyOnce, type RuntimeHost } from "./opencode-v227"
import { buildWorkerEnvironment, loadModelConfiguration, serializeWorkerInput, type WorkerOptions } from "./worker-process"
import { createBudget, systemClock, workerPhaseDeadlines } from "../budget"
import type { SessionMessageInfo } from "@opencode/client"
import { OpenCode } from "@opencode/sdk"
import type { Submission, WorkerProgress } from "./contracts"

const config: WorkerOptions = {
  routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "local-model", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:8080/v1", REVIEW_MODEL_ID: "model-a" } }),
  apiKey: "secret-sentinel", runDirectory: "/tmp/review-runtime", materialDirectory: "/tmp/review-material", timeoutMs: 300_000,
  readLimits: defaultReadLimits, prompts: [{ name: "discover", text: "Review this snapshot" }, { name: "verify", text: "Check each candidate" }],
}
const user: SessionMessageInfo = { id: "input", type: "user", text: "prompt", time: { created: 1 } }
const idle: SessionMessageInfo = { id: "done", type: "idle", outcome: "succeeded", time: { created: 3 } }
const assistant: SessionMessageInfo = { id: "assistant", type: "assistant", model: { providerID: "local", id: "test" }, agent: "build", time: { created: 2 }, content: [{ type: "text", text: "OK" }] }

describe("controlled model runtime", () => {
  test("clamps tool limits and keeps zero and nonnumeric inputs bounded", () => {
    const cases: Array<[unknown, number]> = [[undefined, 100], [0, 1], [18.9, 18], [500, 100], [NaN, 100], [-5, 1]]
    for (const [input, expected] of cases) expect(clampReadLimit(input, 100)).toBe(expected)
  })
  test("limits UTF-8 output by whole lines and includes a truncation marker", () => {
    const budget = emptyReadBudget()
    const limits = { perToolBytes: 256, totalBytes: 512, readLines: 200, grepMatches: 50, globMatches: 50 }
    const output = applyReadBudget(`header\n${"界".repeat(100)}\nsecond line\n`, limits, budget)
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(256)
    expect(output).toContain("Review output truncated")
    expect(output).not.toContain("界")
    expect(budget.truncated).toBe(true)
    expect(budget.consumedBytes).toBe(Buffer.byteLength(output))
  })
  test("reserves the remaining aggregate budget for markers and never exceeds the cap", () => {
    const budget = emptyReadBudget()
    const limits = { perToolBytes: 256, totalBytes: 512, readLines: 200, grepMatches: 50, globMatches: 50 }
    const outputs = [applyReadBudget("a".repeat(240), limits, budget), applyReadBudget("b".repeat(240), limits, budget), applyReadBudget("界".repeat(100), limits, budget)]
    expect(outputs.reduce((total, text) => total + Buffer.byteLength(text), 0)).toBeLessThanOrEqual(512)
    expect(budget.exhausted).toBe(true)
    expect(applyReadBudget("more", limits, budget)).toBe("")
  })
  test("a normal read does not imply missing coverage", () => {
    const budget = emptyReadBudget()
    expect(applyReadBudget("all code\n", defaultReadLimits, budget)).toBe("all code\n")
    expect(budget.truncated).toBe(false)
  })
  test("distinguishes read pagination from line, search, and byte-budget truncation", async () => {
    type Hook = (event: never) => void
    type ToolEvent = {
      sessionID: string
      id: string
      tool: "read" | "grep"
      input: { path: string; limit: number; offset?: number }
      status: "completed"
      result: {
        content: Array<{ type: "text"; text: string }>
        metadata?: { truncated?: boolean }
        output?: { type: "text-page"; offset: number; next?: number }
      }
    }
    const callbacks = new Map<string, Hook>()
    const budget = emptyReadBudget()
    const plugin = createContextLimitsPlugin({
      limits: { perToolBytes: 256, totalBytes: 4_096, readLines: 200, grepMatches: 50, globMatches: 50 },
      budget,
      materialDirectory: process.cwd(),
      onChange: () => {},
      onExhausted: () => {},
    })
    const registerHook = async (name: string, callback: Hook): Promise<{ dispose: () => Promise<void> }> => {
      callbacks.set(name, callback)
      return { dispose: async () => {} }
    }
    await plugin.setup({ tool: { hook: registerHook, transform: async () => ({ dispose: async () => {} }) } } as never)
    const after = callbacks.get("execute.after")
    if (after === undefined) throw new Error("context limits did not register the after hook")
    const record = (input: Omit<ToolEvent, "sessionID" | "status">) => {
      const event: ToolEvent = { sessionID: "session", status: "completed", ...input }
      after(event as never)
      return event
    }

    const page = record({ id: "page", tool: "read", input: { path: ".", limit: 2 },
      result: { content: [{ type: "text", text: "1: first\n2: second\n" }], metadata: { truncated: true }, output: { type: "text-page", offset: 1, next: 3 } } })
    expect(budget.records.at(-1)).toMatchObject({ truncationKind: "pagination", truncated: false, pending: false, firstLine: 1, lastLine: 2 })
    expect(page.result.metadata?.truncated).toBe(true)
    expect(budget.truncated).toBe(false)

    record({ id: "line", tool: "read", input: { path: ".", limit: 2 },
      result: { content: [{ type: "text", text: "1: ... (line truncated to 10 chars)\n" }], output: { type: "text-page", offset: 1 } } })
    expect(budget.records.at(-1)).toMatchObject({ truncationKind: "line-limit", truncated: true, pending: true, firstLine: 1, lastLine: 1 })

    record({ id: "next-line", tool: "read", input: { path: ".", offset: 2, limit: 1 }, result: { content: [{ type: "text", text: "2: full second line\n" }] } })
    expect(budget.records.find(({ callID }) => callID === "line")).toMatchObject({ nextOffset: 1, pending: true })
    record({ id: "retry-line", tool: "read", input: { path: ".", offset: 1, limit: 1 }, result: { content: [{ type: "text", text: "1: guard fully returned\n" }] } })
    expect(budget.records.find(({ callID }) => callID === "line")?.pending).toBe(false)

    record({ id: "empty", tool: "read", input: { path: ".", offset: 2, limit: 2 }, result: { content: [{ type: "text", text: "" }] } })
    expect(budget.records.at(-1)).toMatchObject({ firstLine: null, lastLine: null })
    expect(budget.records.find(({ callID }) => callID === "line")?.pending).toBe(false)

    const search = record({ id: "search", tool: "grep", input: { path: ".", limit: 2 },
      result: { content: [{ type: "text", text: "matching output\n" }], metadata: { truncated: true } } })
    expect(budget.records.at(-1)).toMatchObject({ truncationKind: "search-limit", truncated: true, pending: false, firstLine: null, lastLine: null })
    expect(search.result.metadata?.truncated).toBe(true)

    const clippedSearch = record({ id: "clipped-search", tool: "grep", input: { path: ".", limit: 2 },
      result: { content: [{ type: "text", text: "界".repeat(100) }], metadata: { truncated: true } } })
    expect(budget.records.at(-1)).toMatchObject({ truncationKind: "read-budget", truncated: true, pending: true })
    expect(Buffer.byteLength(clippedSearch.result.content[0]!.text)).toBeLessThanOrEqual(256)
    expect(clippedSearch.result.content[0]!.text).toContain("narrow the search")
    record({ id: "retry-search", tool: "grep", input: { path: ".", limit: 1 },
      result: { content: [{ type: "text", text: "matching output\n" }] } })
    expect(budget.records.find(({ callID }) => callID === "clipped-search")?.pending).toBe(false)

    record({ id: "budget", tool: "read", input: { path: ".", limit: 2 },
      result: { content: [{ type: "text", text: `1: ${"x".repeat(500)}\n` }] } })
    expect(budget.records.at(-1)).toMatchObject({ truncationKind: "read-budget", truncated: true, pending: true, firstLine: null, lastLine: null })
    expect(budget.truncated).toBe(true)
  })
  test("keeps credentials and unrelated environment outside the worker input", () => {
    const deadlines = workerPhaseDeadlines(createBudget(systemClock, 300_000))
    const input = serializeWorkerInput(config, deadlines)
    expect(input).not.toContain(config.apiKey)
    const parsed = workerInputSchema.parse(JSON.parse(input))
    expect(parsed.prompts).toHaveLength(2)
    expect(parsed.phaseDeadlines.discoveryEpochMs).toBe(deadlines.discoveryEpochMs)
    expect(parsed.phaseDeadlines.analysisStopEpochMs).toBeGreaterThan(Date.now() + 280_000)
    const env = buildWorkerEnvironment(config, {})
    expect(env.OPENAI_API_KEY).toBe(config.apiKey)
    expect(Object.keys(env).sort()).toEqual(["HOME", "OPENAI_API_KEY", "PATH", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"])
  })
  test("preserves only the operator's proxy settings alongside the isolated environment", () => {
    const proxy = {
      HTTP_PROXY: "http://upper-proxy.invalid:8080", http_proxy: "http://lower-proxy.invalid:8080",
      HTTPS_PROXY: "http://secure-upper.invalid:8080", https_proxy: "http://secure-lower.invalid:8080",
      ALL_PROXY: "http://fallback-upper.invalid:8080", all_proxy: "http://fallback-lower.invalid:8080",
      NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "",
    }
    const env = buildWorkerEnvironment(config, {
      ...proxy, OPENCODE_CONFIG: "untrusted", NODE_OPTIONS: "--require untrusted", UNRELATED_SECRET: "private",
      HOME: "/ambient/home", PATH: "/ambient/bin", OPENAI_API_KEY: "ambient-key",
    })
    expect(env).toEqual({ ...buildWorkerEnvironment(config, {}), ...proxy })
  })
  test("accepts the existing four-field provider configuration and rejects credentials in endpoint URLs", () => {
    expect(loadModelConfiguration({ REVIEW_MODEL_PROVIDER_ID: "axonhub", REVIEW_MODEL_BASE_URL: "https://example.com/v1", REVIEW_MODEL_ID: "vendor/model", REVIEW_MODEL_API_KEY: "key" }).routing.discovery.providerId).toBe("axonhub")
    expect(() => loadModelConfiguration({})).toThrow()
    expect(() => loadModelConfiguration({ REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "https://user:password@example.com", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "key" })).toThrow()
  })
  test("explicitly denies external-directory access and all tools except read, grep, and glob", () => {
    const permissions = readOnlyPermissions()
    expect(permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    expect(permissions.filter((rule) => rule.effect === "allow").map((rule) => rule.action)).toEqual(["read", "grep", "glob"])
    expect(permissions.at(-1)).toEqual({ action: "external_directory", resource: "*", effect: "deny" })
  })
  test("ignores idle before this prompt and requires a terminal message after its exact ID", () => {
    expect(completedTurn([idle, user, assistant], "input")).toBeUndefined()
    expect(completedTurn([user, assistant, idle], "other-input")).toBeUndefined()
    expect(completedTurn([idle, user, assistant, idle], "input")?.last).toEqual(assistant)
  })
  test("pages all messages and does not combine cursor with order", async () => {
    const calls: unknown[] = []
    const host: Pick<RuntimeHost, "message"> = { message: { list: async (input) => {
      calls.push(input)
      return input.cursor ? { data: [assistant, idle], cursor: {} } : { data: [user], cursor: { next: "page-2" } }
    } } }
    const messages = await listMessages(host, "session")
    expect(messages).toEqual([user, assistant, idle])
    expect(calls).toEqual([{ sessionID: "session", order: "asc" }, { sessionID: "session", cursor: "page-2" }])
    expect(completedTurn(messages, "input")?.idle.outcome).toBe("succeeded")
  })

  test("injects only the preceding phase output into a dependent prompt", () => {
    const prompt = "Verify this result: {{PREVIOUS_PHASE_OUTPUT}}"
    expect(resolvePhasePrompt(prompt, '{"candidates":[]}')).toBe('Verify this result: {"candidates":[]}')
    const literal = '{"rootCause":"$& $` $\u0027 {{PREVIOUS_PHASE_OUTPUT}}"}'
    expect(resolvePhasePrompt(`${prompt}\nPath: {{PREVIOUS_PHASE_OUTPUT}}`, literal)).toBe(`Verify this result: ${literal}\nPath: {{PREVIOUS_PHASE_OUTPUT}}`)
    expect(() => resolvePhasePrompt(prompt)).toThrow("preceding phase")
    expect(resolvePhasePrompt("Independent prompt")).toBe("Independent prompt")
  })

  const userMessage = (id: string, text: string): SessionMessageInfo => ({ id, type: "user", text, time: { created: 1 } })
  const messageHost = (reads: SessionMessageInfo[][]): Pick<RuntimeHost, "message"> => {
    let index = 0
    return { message: { list: async () => ({ data: reads[Math.min(index++, reads.length - 1)]!, cursor: {} }) } }
  }
  const promptHost = (prompt: (input: { sessionID: string; text: string }) => Promise<{ id: string }>, message: Pick<RuntimeHost, "message">): Pick<RuntimeHost, "sessions" | "message"> => {
    return { message: message.message, sessions: { prompt } as never }
  }

  test("recovery proves acceptance from a unique new user message and ignores the baseline", async () => {
    const host = messageHost([
      [userMessage("old-user", "Reply OK.")],
      [userMessage("old-user", "Reply OK."), userMessage("new-user", "Reply OK.")],
    ])
    const accepted = await recoverAcceptedPrompt({ host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: ["old-user"], deadlineEpochMs: Date.now() + 10_000, sleep: async () => {} })
    expect(accepted).toEqual({ kind: "accepted", userMessageId: "new-user" })
  })

  test("recovery fails on multiple matching new user messages and never concludes from one empty read", async () => {
    const ambiguous = await recoverAcceptedPrompt({
      host: messageHost([[userMessage("a", "Reply OK."), userMessage("b", "Reply OK.")]]),
      sessionID: "session", promptText: "Reply OK.", baselineUserIds: [], deadlineEpochMs: Date.now() + 10_000, sleep: async () => {},
    })
    expect(ambiguous).toEqual({ kind: "ambiguous", ids: ["a", "b"] })
    let reads = 0
    const emptyHost: Pick<RuntimeHost, "message"> = { message: { list: async () => { reads++; return { data: [], cursor: {} } } } }
    const missing = await recoverAcceptedPrompt({ host: emptyHost, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [], deadlineEpochMs: Date.now() + 10_000, maxReads: 3, sleep: async () => {} })
    expect(missing).toEqual({ kind: "missing" })
    expect(reads).toBe(3)
  })

  test("a lost prompt response resolves through the same session with exactly one submission", async () => {
    const submissions: Submission[] = []
    let promptCalls = 0
    const host = promptHost(
      async () => { promptCalls++; throw new Error("the response was lost after delivery") },
      messageHost([[userMessage("delivered", "Reply OK.")]]),
    )
    const outcome = await submitPromptExactlyOnce({
      host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [],
      deadlineEpochMs: Date.now() + 10_000, timeoutCode: "discovery-timeout",
      interrupted: new Promise(() => {}), isStopped: () => false,
      report: (submission) => submissions.push(submission), sleep: async () => {},
    })
    expect(outcome).toEqual({ kind: "accepted", userMessageId: "delivered" })
    expect(promptCalls).toBe(1)
    expect(submissions.map(({ kind }) => kind)).toEqual(["submitting", "accepted"])
    expect(submissions[1]).toMatchObject({ userMessageId: "delivered", promptDigest: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })

  test("an interrupted submission without a durable message stays acceptance-unknown and never resends", async () => {
    const submissions: Submission[] = []
    let promptCalls = 0
    let stopped = false
    const host = promptHost(
      async () => { promptCalls++; stopped = true; return new Promise(() => {}) },
      messageHost([[]]),
    )
    const outcome = await submitPromptExactlyOnce({
      host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [],
      deadlineEpochMs: Date.now() + 30, timeoutCode: "discovery-timeout",
      interrupted: Promise.resolve(), isStopped: () => stopped,
      report: (submission) => submissions.push(submission), sleep: async () => {},
    })
    expect(outcome).toMatchObject({ kind: "failed", code: "acceptance-unknown" })
    expect(promptCalls).toBe(1)
    expect(submissions.at(-1)).toMatchObject({ kind: "acceptance-unknown" })
  })

  test("a nested 408 after enqueue and four empty reads never resubmits", async () => {
    const submissions: Submission[] = []
    let promptCalls = 0
    const host = promptHost(
      async () => {
        promptCalls++
        if (promptCalls === 1) {
          throw new Error("response lost after enqueue", { cause: { status: 408 } })
        }
        return { id: "second-delivery" }
      },
      messageHost([[], [], [], [], [userMessage("first-delivery", "Reply OK.")]]),
    )
    const outcome = await submitPromptExactlyOnce({
      host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [],
      deadlineEpochMs: Date.now() + 10_000, timeoutCode: "discovery-timeout",
      interrupted: new Promise(() => {}), isStopped: () => false,
      report: (submission) => submissions.push(submission), sleep: async () => {},
    })
    expect(outcome).toEqual({ kind: "accepted", userMessageId: "first-delivery" })
    expect(promptCalls).toBe(1)
    expect(submissions.map(({ kind }) => kind)).toEqual(["submitting", "accepted"])
  })

  test("an answered rejection without a visible message ends at the deadline", async () => {
    const submissions: Submission[] = []
    let promptCalls = 0
    const host = promptHost(
      async () => {
        promptCalls++
        const rejection = new Error("the server rejected the enqueue")
        ;(rejection as { status?: number }).status = 422
        throw rejection
      },
      messageHost([[]]),
    )
    const outcome = await submitPromptExactlyOnce({
      host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [],
      deadlineEpochMs: Date.now() + 30, timeoutCode: "discovery-timeout",
      interrupted: new Promise(() => {}), isStopped: () => false,
      report: (submission) => submissions.push(submission), sleep: async () => {},
    })
    expect(promptCalls).toBe(1)
    expect(outcome).toMatchObject({ kind: "failed", code: "acceptance-unknown" })
    expect(submissions.at(-1)).toMatchObject({ kind: "acceptance-unknown" })
  })

  test("a post-enqueue 5xx rejection with empty reads never resubmits", async () => {
    const submissions: Submission[] = []
    let promptCalls = 0
    const host = promptHost(
      async () => {
        promptCalls++
        const rejection = new Error("the server failed after an unknown point in enqueue")
        ;(rejection as { status?: number }).status = 500
        throw rejection
      },
      messageHost([[]]),
    )
    const outcome = await submitPromptExactlyOnce({
      host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [],
      deadlineEpochMs: Date.now() + 200, timeoutCode: "discovery-timeout",
      interrupted: new Promise(() => {}), isStopped: () => false,
      report: (submission) => submissions.push(submission), sleep: async () => {},
    })
    expect(promptCalls).toBe(1)
    expect(outcome).toMatchObject({ kind: "failed", code: "acceptance-unknown" })
    expect(submissions.at(-1)).toMatchObject({ kind: "acceptance-unknown" })
  })

  test("a read failure inside an answered-rejection sweep keeps delivery unknown and never resubmits", async () => {
    const submissions: Submission[] = []
    let promptCalls = 0
    const failingReads: Pick<RuntimeHost, "message"> = { message: { list: async () => { throw new Error("the read failed transiently") } } }
    const host = promptHost(
      async () => {
        promptCalls++
        const rejection = new Error("the server rejected the enqueue")
        ;(rejection as { status?: number }).status = 422
        throw rejection
      },
      failingReads,
    )
    const outcome = await submitPromptExactlyOnce({
      host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [],
      deadlineEpochMs: Date.now() + 30, timeoutCode: "discovery-timeout",
      interrupted: new Promise(() => {}), isStopped: () => false,
      report: (submission) => submissions.push(submission), sleep: async () => {},
    })
    expect(promptCalls).toBe(1)
    expect(outcome).toMatchObject({ kind: "failed", code: "acceptance-unknown" })
    expect(submissions.at(-1)).toMatchObject({ kind: "acceptance-unknown" })
  })

  test("a transient read failure stays inside recovery and accepts once the message appears", async () => {
    const submissions: Submission[] = []
    let reads = 0
    const flaky: Pick<RuntimeHost, "message"> = { message: { list: async () => {
      if (reads++ === 0) throw new Error("the read failed transiently")
      return { data: [userMessage("delivered", "Reply OK.")], cursor: {} }
    } } }
    const host = promptHost(
      async () => { throw new Error("the response was lost after delivery") },
      flaky,
    )
    const outcome = await submitPromptExactlyOnce({
      host, sessionID: "session", promptText: "Reply OK.", baselineUserIds: [],
      deadlineEpochMs: Date.now() + 10_000, timeoutCode: "discovery-timeout",
      interrupted: new Promise(() => {}), isStopped: () => false,
      report: (submission) => submissions.push(submission), sleep: async () => {},
    })
    expect(outcome).toEqual({ kind: "accepted", userMessageId: "delivered" })
    expect(submissions.map(({ kind }) => kind)).toEqual(["submitting", "accepted"])
  })
})

test("pins the OpenAI-compatible package on the provider and both configured models", async () => {
  const routing = resolveModelRouting({ env: {
    REVIEW_MODEL_PROVIDER_ID: "opencode-go", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/inference/go/openai/v1",
    REVIEW_MODEL_ID: "claude-haiku-5-5", REVIEW_VERIFICATION_MODEL_ID: "qwen3.8-flash",
  } })
  const input = workerInputSchema.parse(JSON.parse(serializeWorkerInput({ ...config, routing }, workerPhaseDeadlines(createBudget(systemClock, 300_000)))))
  const previousKey = process.env.OPENAI_API_KEY
  let content: unknown
  try {
    process.env.OPENAI_API_KEY = "model-package-test-key"
    await runRuntime(input, new AbortController().signal, () => {}, undefined, async (options) => {
      content = JSON.parse(options?.config?.content ?? "{}")
      throw new Error("stop after capturing the isolated provider configuration")
    })
    expect(content).toMatchObject({ providers: { "opencode-go": {
      package: "aisdk:@ai-sdk/openai-compatible",
      models: {
        "claude-haiku-5-5": { package: "aisdk:@ai-sdk/openai-compatible" },
        "qwen3.8-flash": { package: "aisdk:@ai-sdk/openai-compatible" },
      },
    } } })
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
  }
})

test.each([
  { input: 7, output: 11, reasoning: 19, cache: { read: 13, write: 17 }, expectedInput: 37, expectedOutput: 30 },
  { input: 0, output: 0, reasoning: 19, cache: { read: 13, write: 17 }, expectedInput: 30, expectedOutput: 19 },
])("a colliding catalog model uses chat completions and counts cached input and reasoning output ($input uncached)", async (tokens) => {
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = await mkdtemp(join(tmpdir(), "review-model-package-"))
  const paths: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    paths.push(path)
    if (request.method !== "POST" || path !== "/inference/go/openai/v1/chat/completions") return new Response(null, { status: 404 })
    const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({
      id: "catalog-collision", object: "chat.completion.chunk", created: 0, model: "claude-haiku-5-5",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: tokens.expectedInput, completion_tokens: tokens.expectedOutput, prompt_tokens_details: { cached_tokens: tokens.cache.read, cache_write_tokens: tokens.cache.write }, completion_tokens_details: { reasoning_tokens: tokens.reasoning } } } : {}),
    })}\n\n`
    return new Response(chunk({ content: "OK" }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  } })
  const previousKey = process.env.OPENAI_API_KEY
  try {
    const materialDirectory = join(root, "material")
    const configDirectory = join(root, "config")
    await mkdir(materialDirectory)
    await mkdir(configDirectory)
    process.env.OPENAI_API_KEY = "catalog-collision-test-key"
    const routing = resolveModelRouting({ env: {
      REVIEW_MODEL_PROVIDER_ID: "opencode-go", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/inference/go/openai/v1`,
      REVIEW_MODEL_ID: "claude-haiku-5-5",
    } })
    const input = workerInputSchema.parse(JSON.parse(serializeWorkerInput({
      ...config, routing, materialDirectory, runDirectory: root, prompts: [{ name: "smoke", text: "Reply with OK. Do not use tools." }],
    }, workerPhaseDeadlines(createBudget(systemClock, 60_000)))))
    const result = await runRuntime(input, AbortSignal.timeout(20_000), () => {}, undefined, async (options) => {
      const host = await OpenCode.create(options)
      return { ...host, sessions: { ...host.sessions, get: async (request) => ({
        ...await host.sessions.get(request),
        tokens: { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cache: tokens.cache },
      }) } }
    })
    expect(paths).toEqual(["/inference/go/openai/v1/chat/completions"])
    expect(paths.filter((path) => path.endsWith("/messages"))).toHaveLength(0)
    expect(result.status).toBe("complete")
    expect(result.sessions[0]).toMatchObject({ status: "complete", text: "OK" })
    expect(result.sessions[0]?.usage).toMatchObject({ kind: "known", uncachedInput: tokens.input, cacheRead: tokens.cache.read, cacheWrite: tokens.cache.write, visibleOutput: tokens.output, reasoningOutput: tokens.reasoning })
    expect(result.usage).toMatchObject({ kind: "known", uncachedInput: tokens.input, cacheRead: tokens.cache.read, cacheWrite: tokens.cache.write, visibleOutput: tokens.output, reasoningOutput: tokens.reasoning })
    expect(result.cleanup.hostClosed).toBe(true)
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

test("an initialization that reaches the preparation deadline is cut off with runtime-init", async () => {
  // A real in-process SDK boot raced against an already-passed preparation cap: the timer wins
  // before the host can finish starting, and the abandoned host closes when it settles later.
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = await mkdtemp(join(tmpdir(), "review-init-deadline-"))
  const configDirectory = join(root, "config")
  const materialDirectory = join(root, "material")
  await mkdir(configDirectory, { recursive: true })
  await mkdir(materialDirectory, { recursive: true })
  const previousKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = "init-deadline-key"
  try {
    const input = workerInputSchema.parse({
      purpose: "verified-review",
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:9/v1", REVIEW_MODEL_ID: "scripted-model" } }),
      materialDirectory,
      configDirectory,
      phaseDeadlines: {
        prepareInitEpochMs: Date.now() - 1,
        discoveryEpochMs: null,
        analysisStopEpochMs: Date.now() + 10_000,
        workerKillEpochMs: Date.now() + 12_000,
        finalEpochMs: Date.now() + 15_000,
      },
      readLimits: defaultReadLimits,
      prompts: [{ name: "discover", text: "Reply with OK." }],
    })
    const result = await runRuntime(input, new AbortController().signal, () => {})
    expect(result.status).toBe("failed")
    if (result.status === "complete") throw new Error("invalid result")
    expect(result.code).toBe("runtime-init")
    expect(result.cleanup.hostClosed).toBe(false)
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

test("a fatal setup outcome is durable before the SDK host closes", async () => {
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = await mkdtemp(join(tmpdir(), "review-blocked-close-"))
  const configDirectory = join(root, "config")
  const materialDirectory = join(root, "material")
  const previousKey = process.env.OPENAI_API_KEY
  const closing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const progress: WorkerProgress[] = []
  let pending: ReturnType<typeof runRuntime> | undefined
  try {
    await mkdir(configDirectory)
    await mkdir(materialDirectory)
    process.env.OPENAI_API_KEY = "blocked-close-key"
    const input = workerInputSchema.parse({ ...JSON.parse(serializeWorkerInput({ ...config, materialDirectory }, workerPhaseDeadlines(createBudget(systemClock, 300_000)))), configDirectory })
    pending = runRuntime(input, new AbortController().signal, (record) => progress.push(record), undefined, async (options) => {
      const host = await OpenCode.create(options)
      return {
        ...host,
        model: { ...host.model, list: async () => ({ data: [], cursor: {}, location: { directory: materialDirectory } }) },
        close: async () => {
          closing.resolve()
          await release.promise
          await host.close()
        },
      }
    })
    await Promise.race([closing.promise, pending.then(() => { throw new Error("the host did not enter cleanup") })])
    expect(progress.at(-1)).toMatchObject({
      kind: "terminal", record: { status: "failed", code: "model-config", cleanup: { hostClosed: false } },
    })
    release.resolve()
    expect(await pending).toMatchObject({ status: "failed", code: "model-config", cleanup: { hostClosed: true } })
    expect(progress.at(-1)).toMatchObject({ kind: "terminal", record: { status: "failed", code: "model-config", cleanup: { hostClosed: true } } })
  } finally {
    release.resolve()
    await pending?.catch(() => undefined)
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

test("the shared read arbiter admits the exact 512 KiB boundary and no byte beyond it", async () => {
  const budget = emptyReadBudget()
  const chunk = "x".repeat(32 * 1024)
  const delivered = await Promise.all(Array.from({ length: 16 }, async () => applyReadBudget(chunk, defaultReadLimits, budget)))
  expect(delivered.reduce((sum, value) => sum + Buffer.byteLength(value), 0)).toBe(512 * 1024)
  expect(budget.consumedBytes).toBe(512 * 1024)
  expect(budget.exhausted).toBe(true)
  expect(applyReadBudget("one byte too many", defaultReadLimits, budget)).toBe("")
})

test("salvage requires accepted receipts with matching prompt, snapshot, candidate set and digest", async () => {
  const { salvagePhase, acceptedPhaseText } = await import("./review-output")
  const { hashText } = await import("../canonical-json")
  const { runtimeFailure } = await import("./contracts")
  const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
  const promptDigest = hashText("prompt"), text = '{"candidates":[]}'
  const runtime = { ...runtimeFailure("deadline", "timeout", false, "discovery-timeout"),
    submissions: [{ name: "discover", sessionId: "s", submission: { kind: "accepted" as const, sessionId: "s", userMessageId: "u", promptDigest } }],
    acceptedOutputs: [{ sessionId: "s", promptDigest, snapshot, candidateIds: [], callId: "call", phase: "discover" as const, text }] }
  const phase = { name: "discover", sessionID: "s", status: "timeout" as const, error: "deadline", code: "discovery-timeout" as const, usage: { kind: "unknown" as const, reason: "deadline" } }
  const expected = { promptDigest, snapshot, phase: "discover" as const, candidateIds: [] }
  const salvaged = salvagePhase(phase, runtime, expected)
  expect(salvaged.status).toBe("timeout")
  expect(acceptedPhaseText(salvaged, runtime)).toBe(text)
  for (const changed of [{ ...expected, promptDigest: hashText("other") }, { ...expected, snapshot: { ...snapshot, headSha: "c".repeat(40) } }, { ...expected, candidateIds: ["foreign"] }]) {
    expect(salvagePhase(phase, runtime, changed).salvage).toBeUndefined()
  }
  expect(salvagePhase(phase, { ...runtime, acceptedOutputsCapped: true }, expected).salvage).toBeUndefined()
  expect(salvagePhase({ ...phase, status: "failed", code: "model-refusal" }, runtime, expected).salvage).toBeUndefined()
  expect(acceptedPhaseText(salvaged, { acceptedOutputs: [{ ...runtime.acceptedOutputs[0]!, text: "tampered" }] })).toBeUndefined()
  expect(salvagePhase(phase, { ...runtime, acceptedOutputs: [...runtime.acceptedOutputs, { ...runtime.acceptedOutputs[0]!, callId: "other", text: "conflict" }] }, expected)).toMatchObject({ status: "failed", code: "model-format" })
})

test("salvage binds both submission identities and allows an in-flight submitting turn", async () => {
  const { salvagePhase, verifySalvagedPhase } = await import("./review-output")
  const { hashText } = await import("../canonical-json")
  const { runtimeFailure } = await import("./contracts")
  const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, promptDigest = hashText("prompt")
  const phase = { name: "discover", sessionID: "s", status: "timeout" as const, error: "deadline", code: "discovery-timeout" as const, usage: { kind: "unknown" as const, reason: "deadline" } }
  const expected = { promptDigest, snapshot, phase: "discover" as const, candidateIds: [] }
  const runtime = { ...runtimeFailure("deadline", "timeout", false, "discovery-timeout"),
    submissions: [{ name: "discover", sessionId: "s", submission: { kind: "submitting" as const, sessionId: "s", promptDigest, baselineUserIds: [], submittedAt: "2026-12-12T00:00:00Z" } }],
    acceptedOutputs: [{ sessionId: "s", promptDigest, snapshot, phase: "discover" as const, candidateIds: [], callId: "call", text: '{"candidates":[]}' }] }
  const accepted = salvagePhase(phase, runtime, expected)
  expect(accepted.salvage?.kind).toBe("accepted")
  expect(verifySalvagedPhase(accepted, runtime, expected)).toBe('{"candidates":[]}')
  const variants = [
    { name: "discover", sessionId: "s", submission: { kind: "not-submitted" as const } },
    { name: "discover", sessionId: "s", submission: { kind: "acceptance-unknown" as const, sessionId: "s", promptDigest } },
    { ...runtime.submissions[0]!, name: "verify" },
    { ...runtime.submissions[0]!, submission: { ...runtime.submissions[0]!.submission, sessionId: "other" } },
  ]
  for (const submission of variants) {
    const changed = { ...runtime, submissions: [submission] }
    expect(salvagePhase(phase, changed, expected).salvage).toBeUndefined()
    expect(() => verifySalvagedPhase(accepted, changed, expected)).toThrow("integrity")
  }
  expect(verifySalvagedPhase({ ...phase, salvage: { kind: "none" } }, runtime, expected)).toBeUndefined()
})

test("an unstarted verification batch preserves discovery usage and running response subtotals", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises")
  const { join } = await import("node:path"), { tmpdir } = await import("node:os")
  const { resultToolResponse } = await import("./test-provider")
  const root = await mkdtemp(join(tmpdir(), "unstarted-usage-")), materialDirectory = join(root, "material"), configDirectory = join(root, "config")
  const reference = { side: "head", path: "change.txt", startLine: 1, endLine: 1, excerpt: "change" }
  const candidates = [{ id: "C-1", changeLocation: reference, citations: [reference], trigger: "trigger", rootCause: "cause", consequence: "effect" }]
  let requests = 0
  const providerUsage = { prompt_tokens: 16, prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 }, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 5 } }
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    requests++
    const response = requests === 1 ? resultToolResponse("review_submit_discovery", JSON.stringify({ candidates })) : new Response(`data: ${JSON.stringify({ id: "ack", object: "chat.completion.chunk", created: 0, model: "model", choices: [{ index: 0, delta: { content: "Done" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    return new Response((await response.text()).replace("data: [DONE]", `data: ${JSON.stringify({ choices: [], usage: providerUsage })}\n\ndata: [DONE]`), { headers: response.headers })
  } })
  const originalNow = Date.now, previousKey = process.env.OPENAI_API_KEY
  const progress: WorkerProgress[] = []
  try {
    await mkdir(join(materialDirectory, "head"), { recursive: true }); await mkdir(configDirectory)
    await writeFile(join(materialDirectory, "head/change.txt"), "change\n")
    process.env.OPENAI_API_KEY = "unstarted-usage-key"
    const deadlines = workerPhaseDeadlines(createBudget(systemClock, 60_000))
    const input = workerInputSchema.parse({ ...JSON.parse(serializeWorkerInput({ ...config, runDirectory: root, materialDirectory, routing: resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "model" } }), phaseValidation: { snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, deletedAnchors: [], changedHeadPaths: [reference.path], includedFiles: [{ side: "head", path: reference.path }] }, prompts: [{ name: "discover", text: "Discover" }, { name: "verify", text: "Verify {{PREVIOUS_PHASE_OUTPUT}}" }] }, deadlines)), configDirectory })
    const result = await runRuntime(input, new AbortController().signal, (record) => {
      progress.push(structuredClone(record))
      if (record.kind === "running" && record.record.sessions.some(({ name }) => name === "discover")) Date.now = () => deadlines.analysisStopEpochMs - 1
    })
    expect(result).toMatchObject({ status: "timeout", code: "verification-timeout", sessions: [{ name: "discover", status: "complete" }], usage: { kind: "known", uncachedInput: 22, cacheRead: 4, cacheWrite: 6, visibleOutput: 14, reasoningOutput: 10 } })
    expect(requests).toBe(2)
    expect(progress.some(({ kind, record }) => kind === "running" && record.sessions.length === 0 && record.usage.kind === "unknown" && record.usage.settled?.uncachedInput === 11)).toBe(true)
    expect(progress[0]?.record.usage).toEqual({ kind: "unknown", reason: "active session usage is not settled" })
  } finally {
    Date.now = originalNow
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previousKey
    await server.stop(true); await rm(root, { recursive: true, force: true })
  }
}, 15_000)
