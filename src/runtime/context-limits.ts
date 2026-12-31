import { Plugin } from "@opencode/plugin"
import type { Result } from "@opencode/plugin/promise/tool"
import { realpathSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import { z } from "zod"
import type { ReadBudget, ReadLimits, ReadRecord, TruncationKind } from "./contracts"
export type { ReadBudget, ReadLimits } from "./contracts"

const tools = ["read", "grep", "glob"] as const
const toolNameSchema = z.enum(tools)
const inputSchema = z.looseObject({ path: z.string().optional(), pattern: z.string().optional(), offset: z.int().optional(), limit: z.unknown().optional(),
  include: z.string().optional(), literal: z.boolean().optional(), caseSensitive: z.boolean().optional(), hidden: z.boolean().optional(),
})
const pageSchema = z.object({ type: z.literal("text-page"), offset: z.int().positive(), next: z.int().positive().optional() })
const marker = "\n[Review output truncated; remaining content was not returned. Continue reading from the first omitted line or narrow the search.]"
const lineTruncationMarker = "... (line truncated to "
const byteLength = (text: string) => Buffer.byteLength(text, "utf8")

export function clampReadLimit(requested: unknown, maxLines: number): number {
  return Math.max(1, Math.min(maxLines, typeof requested === "number" && Number.isFinite(requested) ? Math.floor(requested) : maxLines))
}

export function applyReadBudget(source: string, limits: ReadLimits, budget: ReadBudget): string {
  if (budget.exhausted) return ""
  const remaining = Math.max(0, limits.totalBytes - budget.consumedBytes)
  const cap = Math.min(limits.perToolBytes, remaining)
  let output = source
  if (byteLength(source) > cap) {
    const lineBudget = Math.max(0, cap - byteLength(marker))
    let partial = ""
    let bytes = 0
    for (const line of source.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
      const length = byteLength(line)
      if (bytes + length > lineBudget) break
      partial += line
      bytes += length
    }
    output = cap >= byteLength(marker) ? partial + marker : ""
    budget.truncated = true
    if (remaining <= limits.perToolBytes) budget.exhausted = true
  }
  budget.consumedBytes += byteLength(output)
  if (budget.consumedBytes >= limits.totalBytes) budget.exhausted = true
  return output
}

export function isWithin(root: string, path: string): boolean {
  const part = relative(root, path)
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith("../"))
}

export function createContextLimitsPlugin(options: {
  limits: ReadLimits
  budget: ReadBudget
  materialDirectory: string
  onChange: () => void
  onExhausted: () => void
}) {
  const { limits, budget, materialDirectory, onChange, onExhausted } = options
  const cache = new Map<string, { output: Result["output"]; record: ReadRecord }>()
  const nativeOutputs = new Map<string, Result["output"]>()
  const searchInputs = new WeakMap<ReadRecord, string>()
  function effectiveInput(tool: ReadRecord["tool"], raw: unknown) {
    const input = inputSchema.parse(raw)
    const maximum = tool === "read" ? 250 : tool === "grep" ? limits.grepMatches : limits.globMatches
    const fallback = tool === "read" ? limits.readLines : maximum
    return { ...input, limit: clampReadLimit(input.limit ?? fallback, maximum) }
  }
  function inputKey(tool: ReadRecord["tool"], input: ReturnType<typeof effectiveInput>, path: string) {
    const options = tool === "read" ? [input.offset || 1] : tool === "grep"
      ? [input.pattern, input.include, input.literal ?? false, input.caseSensitive ?? true]
      : [input.pattern, input.hidden ?? false]
    return JSON.stringify([tool, path, ...options])
  }
  const invocationKey = (session: string, message: string, call: string) => JSON.stringify([session, message, call])
  const cacheKey = (session: string, key: string, limit: number) => JSON.stringify([session, key, limit])
  return Plugin.define({
    id: "review.context-limits",
    async setup(ctx) {
      const transform = await ctx.tool.transform((editor) => {
        for (const name of tools) editor.update(name, (tool) => {
          const execute = tool.execute
          tool.description += name === "read"
            ? " Review defaults to " + limits.readLines + " lines and allows at most 250."
            : " Review allows up to " + (name === "grep" ? limits.grepMatches : limits.globMatches) + " results."
          tool.execute = async (raw, context) => {
            const input = effectiveInput(name, raw)
            const path = resolve(materialDirectory, input.path ?? ".")
            const previous = cache.get(cacheKey(context.sessionID, inputKey(name, input, path), input.limit))
            if (!previous) {
              const result = await execute(raw, context)
              nativeOutputs.set(invocationKey(context.sessionID, context.messageID, context.id), result.output)
              return result
            }
            const { record, output } = previous
            const next = record.nextOffset === undefined ? "" : " Continue with offset " + record.nextOffset + " for the next page."
            return { output, content: "Exact repeat of completed " + name + " call " + record.callID + ". Reuse the earlier tool result." + next,
              metadata: { reviewRepeatedCall: true } }
          }
        })
      })
      const registrations = [transform]
      try {
        registrations.push(await ctx.tool.hook("execute.before", (event) => {
          const parsed = toolNameSchema.safeParse(event.tool)
          if (!parsed.success) return
          const input = effectiveInput(parsed.data, event.input)
          const { limit } = input
          event.input = input
          if (budget.exhausted) {
            budget.records.push({ sessionID: event.sessionID, callID: event.id, tool: toolNameSchema.parse(event.tool),
              path: input.path ?? ".", pattern: input.pattern, offset: input.offset, limit,
              firstLine: null, lastLine: null, status: "budget-exhausted", returnedBytes: 0, truncated: true, pending: true, truncationKind: "read-budget" })
            onChange()
            onExhausted()
            throw new Error("review read budget exhausted")
          }
          const target = resolve(materialDirectory, input.path ?? ".")
          if (!isWithin(materialDirectory, target)) throw new Error("review tools can only read the prepared material directory")
          let realTarget = target
          try { realTarget = realpathSync(target) } catch { /* native tool reports a missing path */ }
          if (!isWithin(materialDirectory, realTarget)) throw new Error("review tools cannot follow a path outside the material directory")
        }))
        registrations.push(await ctx.tool.hook("execute.after", (event) => {
          const parsed = toolNameSchema.safeParse(event.tool)
          if (!parsed.success) return
          const input = effectiveInput(parsed.data, event.input)
          const record: ReadRecord = {
            sessionID: event.sessionID, callID: event.id, tool: toolNameSchema.parse(event.tool),
            path: resolve(materialDirectory, input.path ?? "."), pattern: input.pattern, offset: input.offset,
            limit: input.limit, firstLine: null, lastLine: null, status: event.status, returnedBytes: 0, truncated: false, pending: false,
          }
          const call = invocationKey(event.sessionID, event.messageID, event.id)
          const nativeOutput = nativeOutputs.get(call)
          nativeOutputs.delete(call)
          if (event.status === "error") {
            budget.records.push(record)
            onChange()
            return
          }
          const content = event.result.content
          const source = typeof content === "string" ? content : (content ?? []).map((part) => part.type === "text" ? part.text : "[Non-text tool output omitted]").join("\n")
          const output = applyReadBudget(source, limits, budget)
          const clipped = output !== source
          const repeated = event.result.metadata?.reviewRepeatedCall === true
          const key = inputKey(record.tool, input, record.path)
          const nativeTruncated = event.result.metadata?.truncated === true
          record.returnedBytes = byteLength(output)
          const lineTruncated = source.includes(lineTruncationMarker)
          const truncationKind: TruncationKind | undefined = clipped
            ? "read-budget"
            : record.tool === "read"
              ? lineTruncated ? "line-limit" : nativeTruncated ? "pagination" : undefined
              : nativeTruncated ? "search-limit" : undefined
          record.truncationKind = truncationKind
          record.truncated = record.truncationKind !== undefined && record.truncationKind !== "pagination"
          record.pending = record.truncationKind === "read-budget" || record.truncationKind === "line-limit"
          budget.truncated ||= record.truncated
          if (repeated) {
            record.repeated = true
            event.result = { content: [{ type: "text", text: output }] }
            budget.records.push(record)
            onChange()
            if (budget.exhausted) onExhausted()
            return
          }
          if (record.tool === "read") {
            const page = pageSchema.safeParse(event.result.output)
            const firstLine = page.success ? page.data.offset : input.offset ?? 1
            const lineNumbers = [...output.matchAll(/^(\d+): /gmu)].map((match) => Number(match[1]))
            const lastLine = lineNumbers.at(-1)
            record.firstLine = lineNumbers[0] ?? null
            record.lastLine = lastLine ?? null
            if (record.truncationKind === "line-limit") record.nextOffset = Number(/^([0-9]+): .*?\.\.\. \(line truncated to /mu.exec(output)?.[1] ?? record.firstLine ?? firstLine)
            else if (record.truncated) record.nextOffset = lastLine === undefined ? Math.max(1, firstLine) : lastLine + 1
            else if (record.truncationKind === "pagination" && page.success) record.nextOffset = page.data.next
            for (const previous of budget.records) {
              if (previous.sessionID !== record.sessionID || !previous.pending || previous.tool !== "read" || previous.path !== record.path || previous.nextOffset === undefined) continue
              if (record.firstLine === null || lastLine === undefined || record.firstLine > previous.nextOffset || lastLine < previous.nextOffset) continue
              if (previous.truncationKind === "line-limit") {
                if (!record.truncated) previous.pending = false
                continue
              }
              if (record.truncated) previous.nextOffset = record.nextOffset
              else previous.pending = false
            }
          } else if (!record.truncated) {
            for (const previous of budget.records) {
              if (previous.sessionID === record.sessionID && searchInputs.get(previous) === key) previous.pending = false
            }
          }
          if (record.tool !== "read") searchInputs.set(record, key)
          if (!record.truncated && !record.pending && nativeOutput !== undefined) {
            cache.set(cacheKey(event.sessionID, key, input.limit), { output: nativeOutput, record })
          }
          event.result = { content: [{ type: "text", text: output }], metadata: { ...event.result.metadata, truncated: record.truncated || record.truncationKind === "pagination" } }
          budget.records.push(record)
          onChange()
          if (budget.exhausted) onExhausted()
        }))
        return async () => { await Promise.all(registrations.map((entry) => entry.dispose())) }
      } catch (error) {
        await Promise.all(registrations.map((entry) => entry.dispose()))
        throw error
      }
    },
  })
}
