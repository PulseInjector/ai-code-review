import { Plugin } from "@opencode/plugin"
import { z } from "zod"
import { aggregateUsage, unavailableUsage, type Usage } from "../usage"
import type { RuntimeTrace } from "../history-wire"
import { REQUEST_LEDGER_CAP, type RequestRecord } from "./contracts"

const count = z.int().nonnegative().optional()
const providerUsageSchema = z.object({
  prompt_tokens: count, completion_tokens: count, prompt_cache_hit_tokens: count, prompt_cache_miss_tokens: count, cache_creation_input_tokens: count,
  prompt_tokens_details: z.object({ cached_tokens: count, cache_write_tokens: count, cache_creation_tokens: count }).optional(),
  completion_tokens_details: z.object({ reasoning_tokens: count }).optional(),
})
const envelopeSchema = z.object({ usage: providerUsageSchema.nullish() })

export function parseProviderUsage(value: unknown): Extract<Usage, { kind: "known" }> {
  const parsed = providerUsageSchema.safeParse(value)
  const result = unavailableUsage()
  if (!parsed.success) return result
  const raw = parsed.data
  const alias = (...values: (number | undefined)[]): number | null | undefined => {
    const present = values.filter((value): value is number => value !== undefined)
    return present.some((value) => value !== present[0]) ? null : present[0]
  }
  const read = alias(raw.prompt_tokens_details?.cached_tokens, raw.prompt_cache_hit_tokens)
  const write = alias(raw.prompt_tokens_details?.cache_write_tokens, raw.prompt_tokens_details?.cache_creation_tokens, raw.cache_creation_input_tokens)
  const reasoning = raw.completion_tokens_details?.reasoning_tokens, miss = raw.prompt_cache_miss_tokens
  result.cacheRead = read ?? null; result.cacheWrite = write ?? null; result.reasoningOutput = reasoning ?? null
  if (miss !== undefined) {
    const observedInput = miss + (read ?? 0) + (write ?? 0)
    const consistent = read !== null && write !== null && (raw.prompt_tokens === undefined ||
      (read !== undefined && write !== undefined ? raw.prompt_tokens === observedInput : raw.prompt_tokens >= observedInput))
    result.uncachedInput = consistent ? miss : null
  } else result.uncachedInput = raw.prompt_tokens !== undefined && read != null && write != null && raw.prompt_tokens >= read + write ? raw.prompt_tokens - read - write : null
  result.visibleOutput = raw.completion_tokens !== undefined && reasoning !== undefined && raw.completion_tokens >= reasoning ? raw.completion_tokens - reasoning : null
  for (const key of ["uncachedInput", "cacheRead", "cacheWrite", "visibleOutput", "reasoningOutput"] as const) result.missing[key] = result[key] === null ? 1 : 0
  result.evidence = "provider-fields"
  return result
}

// Observe raw provider field presence while forwarding the original bytes with
// backpressure. No response body is cloned, buffered without a cap, or persisted.
export function createMetering(now = () => performance.now(), wallTime = () => Date.now()) {
  const sessions = new Map<string, { usage: Usage; complete: boolean }[]>()
  const attempts = new WeakMap<object, { request: RequestRecord; started: number; trace: RuntimeTrace }>()
  const records: { request: RequestRecord; trace: RuntimeTrace }[] = []
  return {
    registerAttempt(request: object, record: RequestRecord) {
      if (records.length >= REQUEST_LEDGER_CAP || record.logicalCall === undefined) return
      const trace: RuntimeTrace = { sessionId: record.sessionId, requestSequence: record.sequence,
        logicalCall: record.logicalCall, attempt: record.attempt, firstDecodedEventMs: null, doneMs: null, streamEofMs: null, termination: null }
      attempts.set(request, { request: record, started: now(), trace })
      records.push({ request: record, trace })
    },
    settledUsage(sessionId: string): Usage {
      const records = sessions.get(sessionId)
      if (!records?.length) return unavailableUsage()
      return aggregateUsage(records.map(({ complete, usage }) => complete ? usage : { kind: "unknown", reason: "provider response usage did not settle" }))
    },
    unsettledUsage(sessionId: string, reason: string): Usage {
      const completed = sessions.get(sessionId)?.filter(({ complete }) => complete).map(({ usage }) => usage) ?? []
      return completed.length ? aggregateUsage([...completed, { kind: "unknown", reason }]) : { kind: "unknown", reason }
    },
    traces(sessionId?: string): RuntimeTrace[] {
      return records.filter(({ trace }) => sessionId === undefined || trace.sessionId === sessionId).map(({ request, trace }) => ({
        ...trace, termination: trace.termination ?? (request.outcome === "transport-error" ? "transport-error" : null),
      }))
    },
    cancelSession(sessionId: string) {
      for (const { request, trace } of records) if (trace.sessionId === sessionId && trace.termination === null && request.outcome !== "transport-error" && (request.status === 200 || request.outcome === "started")) trace.termination = "canceled"
    },
    plugin: Plugin.define({ id: "review.metering", async setup(ctx) {
      const registration = await ctx.session.hook("http.response", (event) => {
        if (event.response.status !== 200 || !event.response.body) return
        const record: { usage: Usage; complete: boolean } = { usage: unavailableUsage(), complete: false }
        sessions.set(event.sessionID, [...sessions.get(event.sessionID) ?? [], record])
        const attempt = attempts.get(event.request)
        const trace = attempt?.trace
        const decoder = new TextDecoder(), sse = event.response.headers.get("content-type")?.includes("text/event-stream") === true
        let pending = "", overflow = false, observed = false, done = false
        let canceled = false
        const elapsed = () => Math.max(0, Math.floor(now() - (attempt?.started ?? now())))
        const expired = () => event.request?.signal.aborted || (attempt?.request.deadlineEpochMs ?? Infinity) <= wallTime()
        const firstEvent = () => { if (trace) trace.firstDecodedEventMs ??= elapsed() }
        const observe = (line: string) => {
          const text = sse ? line.startsWith("data:") ? line.slice(5).trim() : "" : line
          if (text === "[DONE]") {
            record.complete = true
            done = true
            firstEvent()
            if (trace) { trace.doneMs ??= elapsed(); trace.termination = "done" }
            return
          }
          if (!text) return
          try {
            const value: unknown = JSON.parse(text)
            firstEvent()
            const parsed = envelopeSchema.safeParse(value)
            if (parsed.success && parsed.data.usage != null) {
              // Repeated usage chunks do not establish which value is authoritative.
              record.usage = observed ? unavailableUsage() : parseProviderUsage(parsed.data.usage)
              observed = true
            }
          } catch { /* Non-usage protocol frames carry no metering evidence. */ }
        }
        const reader = event.response.body.getReader()
        event.response = new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await reader.read()
              if (canceled) return
              if (next.done) {
                if (expired()) {
                  if (trace && !done) trace.termination = "canceled"
                  controller.close()
                  return
                }
                if (!overflow) observe(pending + decoder.decode())
                record.complete = true
                if (trace) { trace.streamEofMs = elapsed(); trace.termination = done ? "done" : "eof" }
                controller.close()
              } else {
                controller.enqueue(next.value)
                const text = decoder.decode(next.value, { stream: true })
                if (overflow) {
                  if (!sse) return
                  const newline = text.indexOf("\n")
                  if (newline < 0) return
                  overflow = false; pending = text.slice(newline + 1)
                } else pending += text
                if (sse) {
                  let newline: number
                  while ((newline = pending.indexOf("\n")) >= 0) { const line = pending.slice(0, newline); pending = pending.slice(newline + 1); if (line.length <= 65_536) observe(line) }
                }
                if (pending.length > (sse ? 65_536 : 1_048_576)) { pending = ""; overflow = true }
              }
            } catch (error) {
              if (canceled) return
              if (trace) trace.termination = expired() ? (done ? "done" : "canceled") : "transport-error"
              controller.error(error)
            }
          },
          async cancel(reason) {
            canceled = true
            if (trace && !done) trace.termination = "canceled"
            await reader.cancel(reason)
          },
        }, { highWaterMark: 0 }), { status: event.response.status, statusText: event.response.statusText, headers: event.response.headers })
      })
      return () => registration.dispose()
    } }),
  }
}
