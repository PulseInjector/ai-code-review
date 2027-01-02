import { expect, test } from "bun:test"
import { parseProviderUsage } from "./metering"
import { aggregateUsage, unavailableUsage, usageTotals } from "../usage"

test("absent provider categories remain null and explicit zero remains observed", () => {
  const absent = parseProviderUsage({ prompt_tokens: 15, completion_tokens: 4 })
  expect(absent).toMatchObject({ kind: "known", uncachedInput: null, cacheRead: null, cacheWrite: null, visibleOutput: null, reasoningOutput: null })
  expect(usageTotals(absent)).toBeNull()
  const raw = parseProviderUsage({ prompt_tokens: 15, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } })
  expect(raw).toMatchObject({ uncachedInput: 15, cacheRead: 0, cacheWrite: 0, visibleOutput: 4, reasoningOutput: 0, missing: { cacheRead: 0 } })
  expect(usageTotals(raw)).toEqual({ inputTokens: 15, outputTokens: 4 })
  const mixed = aggregateUsage([raw, unavailableUsage()])
  expect(mixed).toMatchObject({ kind: "known", uncachedInput: 15, visibleOutput: 4, missing: { uncachedInput: 1, visibleOutput: 1 } })
  expect(usageTotals(mixed)).toBeNull()
})

test("invalid counts cannot establish a provider category", () => {
  for (const raw of [{ prompt_tokens: -1 }, { prompt_tokens: 1.5 }, { completion_tokens_details: { reasoning_tokens: "0" } }]) {
    expect(parseProviderUsage(raw)).toEqual(unavailableUsage())
  }
})

test("explicit compatible cache aliases retain presence and reject contradictions", () => {
  expect(parseProviderUsage({ prompt_tokens: 15, prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 10 })).toMatchObject({ uncachedInput: 10, cacheRead: 5, cacheWrite: null })
  expect(parseProviderUsage({ prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 5, cache_creation_tokens: 3 }, cache_creation_input_tokens: 3 })).toMatchObject({ uncachedInput: 12, cacheRead: 5, cacheWrite: 3 })
  expect(parseProviderUsage({ prompt_cache_miss_tokens: 7, cache_creation_input_tokens: 4 })).toMatchObject({ uncachedInput: 7, cacheRead: null, cacheWrite: 4 })
  for (const raw of [
    { prompt_tokens_details: { cached_tokens: 5 }, prompt_cache_hit_tokens: 6 },
    { prompt_tokens: 15, prompt_cache_miss_tokens: 10, prompt_cache_hit_tokens: 6 },
    { prompt_tokens: 15, prompt_cache_miss_tokens: 9, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 0 } },
  ]) expect(parseProviderUsage(raw).uncachedInput).toBeNull()
  expect(parseProviderUsage({ prompt_tokens_details: { cached_tokens: 5 }, prompt_cache_hit_tokens: 6 }).cacheRead).toBeNull()
  expect(parseProviderUsage({ prompt_tokens_details: { cache_write_tokens: 3, cache_creation_tokens: 4 }, cache_creation_input_tokens: 3 }).cacheWrite).toBeNull()
  expect(parseProviderUsage({ prompt_tokens_details: { cache_creation_tokens: 3 }, cache_creation_input_tokens: 4 }).cacheWrite).toBeNull()
})

async function observer(now?: () => number) {
  const { createMetering } = await import("./metering")
  const metering = createMetering(now)
  let sequence = 0
  let hook: ((event: never) => void) | undefined
  await metering.plugin.setup({ session: { hook: async (_name: string, callback: (event: never) => void) => {
    hook = callback
    return { dispose: () => {} }
  } } } as never)
  return { metering, observe(response: Response, sessionID = "session") {
    if (!hook) throw new Error("metering hook was not registered")
    const request = new Request("http://localhost")
    metering.registerAttempt(request, { sequence: ++sequence, logicalCall: sequence, attempt: 1, sessionId: sessionID,
      phase: "discovery", kind: "primary", startedAt: "2026-12-31T00:00:00Z", finishedAt: null, status: 200, outcome: "response" })
    const event = { sessionID, response, request }
    hook(event as never)
    return event.response
  } }
}

const providerUsage = { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 3 }, completion_tokens: 7, completion_tokens_details: { reasoning_tokens: 2 } }

test("completed request subtotals survive an unfinished response and explicit unsettled exits", async () => {
  const { metering, observe } = await observer()
  await observe(Response.json({ usage: providerUsage })).text()
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("data: {}\n\n")); controller.error(new Error("interrupted")) } })
  await expect(observe(new Response(stream, { headers: { "content-type": "text/event-stream" } })).text()).rejects.toThrow()
  for (const usage of [metering.settledUsage("session"), metering.unsettledUsage("session", "phase timed out")]) {
    expect(usage).toMatchObject({ kind: "unknown", settled: { uncachedInput: 12, cacheRead: 5, cacheWrite: 3, visibleOutput: 5, reasoningOutput: 2, missing: { uncachedInput: 1, cacheRead: 1, cacheWrite: 1, visibleOutput: 1, reasoningOutput: 1 } } })
  }
  expect(metering.unsettledUsage("no-requests", "stopped")).toEqual({ kind: "unknown", reason: "stopped" })
})

test("large non-SSE JSON retains usage and SSE resumes after an overflowing line", async () => {
  const { metering, observe } = await observer()
  const json = JSON.stringify({ content: "x".repeat(100_000), usage: providerUsage })
  expect(await observe(new Response(json, { headers: { "content-type": "application/json" } })).text()).toBe(json)
  expect(metering.settledUsage("session")).toMatchObject({ kind: "known", uncachedInput: 12, visibleOutput: 5 })
  const sse = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode(`data: ${"x".repeat(70_000)}`))
    controller.enqueue(new TextEncoder().encode(`\ndata: ${JSON.stringify({ usage: providerUsage })}\n\ndata: [DONE]\n\n`))
    controller.close()
  } })
  await observe(new Response(sse, { headers: { "content-type": "text/event-stream" } }), "sse").text()
  expect(metering.settledUsage("sse")).toMatchObject({ kind: "known", cacheRead: 5, cacheWrite: 3 })
})

test("attempt traces distinguish done, clean EOF, and transport error without buffering", async () => {
  const { metering, observe } = await observer()
  const done = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("data: {}\n\ndata: [DONE]\n\n")); controller.close() } })
  await observe(new Response(done, { headers: { "content-type": "text/event-stream" } }), "done").text()
  const eof = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("data: {}\n\n")); controller.close() } })
  await observe(new Response(eof, { headers: { "content-type": "text/event-stream" } }), "eof").text()
  const failed = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("data: {}\n\n")); controller.error(new Error("transport")) } })
  await expect(observe(new Response(failed, { headers: { "content-type": "text/event-stream" } }), "failed").text()).rejects.toThrow("transport")
  expect(metering.traces().map(trace => trace.termination)).toEqual(["done", "eof", "transport-error"] )
  expect(metering.traces("failed")[0]).toMatchObject({ firstDecodedEventMs: null, streamEofMs: null })
})


test("the DONE timestamp survives a consumer stopping before physical EOF", async () => {
  let now = 0
  const { metering, observe } = await observer(() => now)
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode("data: {}\n\ndata: [DONE]\n\n"))
  } })
  const reader = observe(new Response(stream, { headers: { "content-type": "text/event-stream" } })).body!.getReader()
  now = 7
  await reader.read()
  now = 13
  await reader.cancel()
  expect(metering.traces()[0]).toMatchObject({ firstDecodedEventMs: 7, doneMs: 7, streamEofMs: null, termination: "done" })
})
