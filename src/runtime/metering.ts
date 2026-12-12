import { Plugin } from "@opencode/plugin"
import { z } from "zod"
import { aggregateUsage, unavailableUsage, type Usage } from "../usage"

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
export function createMetering() {
  const sessions = new Map<string, { usage: Usage; complete: boolean }[]>()
  return {
    settledUsage(sessionId: string): Usage {
      const records = sessions.get(sessionId)
      if (!records?.length) return unavailableUsage()
      return aggregateUsage(records.map(({ complete, usage }) => complete ? usage : { kind: "unknown", reason: "provider response usage did not settle" }))
    },
    unsettledUsage(sessionId: string, reason: string): Usage {
      const completed = sessions.get(sessionId)?.filter(({ complete }) => complete).map(({ usage }) => usage) ?? []
      return completed.length ? aggregateUsage([...completed, { kind: "unknown", reason }]) : { kind: "unknown", reason }
    },
    plugin: Plugin.define({ id: "review.metering", async setup(ctx) {
      const registration = await ctx.session.hook("http.response", (event) => {
        if (event.response.status !== 200 || !event.response.body) return
        const record: { usage: Usage; complete: boolean } = { usage: unavailableUsage(), complete: false }
        sessions.set(event.sessionID, [...sessions.get(event.sessionID) ?? [], record])
        const decoder = new TextDecoder(), sse = event.response.headers.get("content-type")?.includes("text/event-stream") === true
        let pending = "", overflow = false, observed = false
        const observe = (line: string) => {
          const text = sse ? line.startsWith("data:") ? line.slice(5).trim() : "" : line
          if (text === "[DONE]") { record.complete = true; return }
          if (!text) return
          try {
            const parsed = envelopeSchema.safeParse(JSON.parse(text))
            if (parsed.success && parsed.data.usage != null) {
              // Repeated usage chunks do not establish which value is authoritative.
              record.usage = observed ? unavailableUsage() : parseProviderUsage(parsed.data.usage)
              observed = true
            }
          } catch { /* Non-usage protocol frames carry no metering evidence. */ }
        }
        const transform = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            controller.enqueue(chunk)
            const text = decoder.decode(chunk, { stream: true })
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
          },
          flush() { if (!overflow) observe(pending + decoder.decode()); record.complete = true },
        })
        event.response = new Response(event.response.body.pipeThrough(transform), { status: event.response.status, statusText: event.response.statusText, headers: event.response.headers })
      })
      return () => registration.dispose()
    } }),
  }
}
