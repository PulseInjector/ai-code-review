import type { SessionStepPolicy } from "../budget-policy"
import type { reviewSessionTraceSchema } from "../history-wire"
import { specialistSessionNameSchema } from "../orchestration"
import { Plugin } from "@opencode/plugin"
import { z } from "zod"
import type { SessionMessageInfo } from "@opencode/client"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { discoveryOutputSchema, verificationOutputSchema, type Candidate } from "../contracts"
import { validateDiscoveryValue, validateVerificationValue } from "../phase-validation"
import type { OutputSubmissionTrace, PhaseValidation } from "./contracts"
import { recheckOutputSchema, validateRecheckValue } from "../rechecks"
import type { Finding } from "../finding"
import type { Snapshot } from "../contracts"
import { hashText } from "../canonical-json"
import type { PhaseResult, RuntimeResult, RequestRecord } from "./contracts"
import type { Failure } from "../pr-contracts"

const definitions = {
  discover: { name: "review_submit_discovery", schema: discoveryOutputSchema },
  verify: { name: "review_submit_verification", schema: verificationOutputSchema },
  recheck: { name: "review_submit_rechecks", schema: recheckOutputSchema },
} as const

export type ReviewPhase = { name: "discover" } | { name: "verify"; candidates: Candidate[] }
  | { name: "recheck"; due: Finding[]; snapshot: Snapshot }
type Binding = { phase: ReviewPhase; signal: AbortSignal; deadlineEpochMs: number; promptDigest: ReturnType<typeof hashText>; promptBytes: number; steps: SessionStepPolicy }
type SessionBinding = Binding & { completedToolRounds: number; firstSubmissionRound: number | null; submissionRejections: number; checkpointReached: boolean; narrowingReason: "none" | "step-budget" | "time-pressure"; submitted: boolean; observed?: RoundTrace; finalized?: boolean }
type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
type RoundTrace = Pick<z.infer<typeof reviewSessionTraceSchema>, "toolRounds" | "firstSubmissionRound" | "submissionRejections">
const isSubmissionTool = (name: string) => Object.values(definitions).some(definition => definition.name === name)

function traceRounds(assistants: readonly Assistant[]): RoundTrace {
  const trace: RoundTrace = { toolRounds: 0, firstSubmissionRound: null, submissionRejections: 0 }
  for (const assistant of assistants) {
    const calls = assistant.content.filter(part => part.type === "tool")
    if (!calls.length) continue
    for (const call of calls) if (isSubmissionTool(call.name)) {
      trace.firstSubmissionRound ??= trace.toolRounds + 1
      if (call.state.status === "error") trace.submissionRejections++
    }
    if (calls.every(({ state }) => state.status === "completed" || state.status === "error")) trace.toolRounds++
  }
  return trace
}

function correctionTurns(binding: SessionBinding, completedRounds: number) {
  return Math.max(0, binding.steps.maxSteps - binding.steps.closingTurns - completedRounds)
}

const wrapUpPrefix = "CRITICAL - MAXIMUM STEPS REACHED\n\nThe maximum number of steps allowed for this task has been reached."
const isWrapUp = (text: string) => text.startsWith(wrapUpPrefix)
const wireMessageSchema = z.looseObject({ role: z.string(), content: z.union([z.string(), z.array(z.looseObject({ text: z.string().optional() }))]).nullish() })

function completedRounds(messages: SessionContext["messages"]): number {
  const completed = new Set<string>()
  let round: { messageId: string; pending: Set<string> } | undefined
  for (const message of messages) {
    if (message.role === "assistant") {
      round = message.id ? { messageId: message.id, pending: new Set(message.content.flatMap((part) => part.type === "tool-call" ? [part.id] : [])) } : undefined
      if (round?.pending.size === 0) round = undefined
    } else if (message.role !== "tool") round = undefined
    if (!round || (message.role !== "assistant" && message.role !== "tool")) continue
    for (const part of message.content) if (part.type === "tool-result") round.pending.delete(part.id)
    if (!round.pending.size) completed.add(round.messageId)
  }
  return completed.size
}

export function reviewOutputTool(name: string): string | undefined {
  return name.startsWith("recheck-") ? definitions.recheck.name : name.startsWith("verify") ? definitions.verify.name
    : (name === "discover" || specialistSessionNameSchema.safeParse(name).success) ? definitions.discover.name : undefined
}

export function createReviewOutput(options: { validation: PhaseValidation; materialDirectory: string; onChange?: () => void; finalizationMarginMs: number }) {
  const bindings = new Map<string, SessionBinding>()
  const acceptedOutputs: NonNullable<RuntimeResult["acceptedOutputs"]> = []
  const failures = new Map<string, string>()
  const stops = new Map<string, "step-budget-exhausted">()
  let capped = false
  const plugin = Plugin.define({
    id: "review.structured-output",
    async setup(ctx) {
      const registration = await ctx.tool.transform((editor) => {
        for (const [name, definition] of Object.entries(definitions)) {
          editor.add({
            name: definition.name,
            description: `Submit the final ${name} result. Exact snapshot evidence is validated. If rejected, correct the arguments before submitting again. After acceptance, end your turn.`,
            input: definition.schema,
            options: { codemode: false, permission: definition.name },
            async execute(input, context) {
              const binding = bindings.get(context.sessionID)
              try {
                if (!binding || binding.phase.name !== name) throw new Error("result submission does not belong to this review phase")
                if (failures.has(context.sessionID)) throw new Error("result submission failed after acceptance")
                const checkActive = () => {
                  context.signal.throwIfAborted()
                  binding.signal.throwIfAborted()
                  if (bindings.get(context.sessionID) !== binding || Date.now() >= binding.deadlineEpochMs) {
                    throw new Error("review result validation exceeded its phase deadline")
                  }
                }
                checkActive()
                binding.firstSubmissionRound ??= binding.completedToolRounds + 1
                if (Buffer.byteLength(JSON.stringify(input)) > 256 * 1024) throw new Error("review output exceeds the phase output limit")
                if (binding.phase.name === "discover") {
                  await validateDiscoveryValue(input, options.validation, options.materialDirectory)
                } else if (binding.phase.name === "verify") {
                  await validateVerificationValue(input, binding.phase.candidates, options.validation, options.materialDirectory)
                } else {
                  await validateRecheckValue(input, binding.phase.due, binding.phase.snapshot, options.validation, options.materialDirectory)
                }
                checkActive()
                const receipt = { sessionId: context.sessionID, promptDigest: binding.promptDigest,
                  snapshot: options.validation.snapshot, phase: binding.phase.name,
                  candidateIds: binding.phase.name === "verify" ? binding.phase.candidates.map(({ id }) => id)
                    : binding.phase.name === "recheck" ? binding.phase.due.map(({ id }) => id) : [],
                  callId: context.id, text: JSON.stringify(input) }
                if (!acceptedOutputs.some(({ sessionId, callId }) => sessionId === receipt.sessionId && callId === receipt.callId)) {
                  if (acceptedOutputs.length < 24 && acceptedOutputs.reduce((sum, output) => sum + Buffer.byteLength(output.text), 0) + Buffer.byteLength(receipt.text) <= 1_048_576) acceptedOutputs.push(receipt)
                  else capped = true
                }
                binding.submitted = true
                options.onChange?.()
                return { content: "Review result accepted. End your turn without another submission.", metadata: { reviewAccepted: true } }
              } catch (error) {
                if (binding) binding.submissionRejections++
                if (binding?.submitted) {
                  for (let index = acceptedOutputs.length - 1; index >= 0; index--) if (acceptedOutputs[index]!.sessionId === context.sessionID) acceptedOutputs.splice(index, 1)
                  failures.set(context.sessionID, error instanceof Error ? error.message.slice(0, 2_000) : "result validation failed after acceptance")
                  options.onChange?.()
                }
                options.onChange?.()
                if (!binding || !(error instanceof Error)) throw error
                error.message += " Submission/correction turns remaining: " + correctionTurns(binding, binding.completedToolRounds + 1) + "."
                throw error
              }
            },
          })
        }
      })
      const registrations = [registration]
      try {
        registrations.push(await ctx.session.hook("context", (event) => {
          const binding = bindings.get(event.sessionID)
          if (!binding || binding.submitted) return
          const last = event.messages.at(-1)
          if (last?.role === "assistant" && !last.id && last.content.some((part) => part.type === "text" && isWrapUp(part.text))) return
          const activeTool = definitions[binding.phase.name].name
          const { checkpointRound, submitOnlyAfterRound } = binding.steps
          binding.completedToolRounds = Math.max(binding.completedToolRounds, completedRounds(event.messages))
          const checkpoint = !binding.checkpointReached && binding.completedToolRounds >= checkpointRound
          binding.checkpointReached ||= checkpoint
          if (binding.narrowingReason === "none") {
            if (binding.completedToolRounds >= submitOnlyAfterRound) binding.narrowingReason = "step-budget"
            else if (binding.deadlineEpochMs - Date.now() < options.finalizationMarginMs) binding.narrowingReason = "time-pressure"
          }
          const rejected = last?.role === "tool" && last.content.some(part => part.type === "tool-result" &&
            isSubmissionTool(part.name) && part.result.type === "error")
          const remaining = rejected ? " Submission/correction turns remaining: " + correctionTurns(binding, binding.completedToolRounds) + "." : ""
          if (binding.narrowingReason !== "none") {
            for (const name of Object.keys(event.tools)) if (name !== activeTool) delete event.tools[name]
            event.messages.push({ role: "user", content: [{ type: "text", text: "Submit now with " + activeTool + " using the exact evidence already gathered. If the submission is rejected, correct the arguments and resubmit." + remaining }] })
          } else if (checkpoint || rejected) {
            const text = checkpoint ? "Evidence checkpoint. Prepare your " + activeTool + " submission using exact excerpts from evidence already gathered. Use remaining reads only to resolve missing evidence." : "Correct the rejected submission."
            event.messages.push({ role: "user", content: [{ type: "text", text: text + remaining }] })
          }
          if (checkpoint || binding.narrowingReason !== "none" || binding.completedToolRounds) options.onChange?.()
        }))
        const requestHook = await ctx.session.hook("http.request", async (event) => {
          const binding = bindings.get(event.sessionID)
          if (event.kind !== "primary" || !binding) return
          const body = z.looseObject({ tools: z.array(z.unknown()).optional(), tool_choice: z.unknown().optional() }).parse(await event.request.clone().json())
          if (body.tool_choice === "none" && Array.isArray(body.messages)) {
            const last = wireMessageSchema.safeParse(body.messages.at(-1))
            const content = last.data?.content
            const text = typeof content === "string" ? content : content?.map((part) => part.text ?? "").join("")
            if (last.data?.role !== "assistant" || !text || !isWrapUp(text)) return
            if (!binding.submitted) {
              stops.set(event.sessionID, "step-budget-exhausted")
              throw new Error("The review step budget ended before a valid submission.")
            }
            body.messages[body.messages.length - 1] = { role: "user", content: "The review result was accepted. End the turn with a short acknowledgement." }
          } else {
            if (!body.tools?.length || body.tool_choice === "none") return
            body.tool_choice = binding.submitted ? "none" : "required"
          }
          const headers = new Headers(event.request.headers)
          headers.delete("content-length")
          event.request = new Request(event.request, {
            headers, body: JSON.stringify(body),
          })
        })
        registrations.push(requestHook)
        return async () => { await Promise.all(registrations.map((entry) => entry.dispose())) }
      } catch (error) {
        await Promise.all(registrations.map((entry) => entry.dispose()))
        throw error
      }
    },
  })
  return {
    plugin,
    evidence: () => ({ acceptedOutputs: [...acceptedOutputs], acceptedOutputsCapped: capped }),
    observeMessages(sessionId: string, assistants: readonly Assistant[], finalized: boolean) {
      const binding = bindings.get(sessionId)
      if (!binding) return
      const trace = traceRounds(assistants)
      if (finalized === binding.finalized && trace.toolRounds === binding.observed?.toolRounds &&
        trace.firstSubmissionRound === binding.observed.firstSubmissionRound && trace.submissionRejections === binding.observed.submissionRejections) return
      binding.observed = trace
      binding.finalized = finalized
      options.onChange?.()
    },
    sessionTrace(sessionId: string) {
      const binding = bindings.get(sessionId)
      if (!binding) return undefined
      const trace = binding.finalized && binding.observed ? binding.observed : {
        toolRounds: Math.max(binding.observed?.toolRounds ?? 0, binding.completedToolRounds + Number(binding.submitted)),
        firstSubmissionRound: binding.observed?.firstSubmissionRound ?? binding.firstSubmissionRound,
        submissionRejections: Math.max(binding.observed?.submissionRejections ?? 0, binding.submissionRejections),
      }
      return { promptBytes: binding.promptBytes, ...trace, checkpointTriggered: binding.checkpointReached,
        submitOnlyTriggered: binding.narrowingReason !== "none", narrowingReason: binding.narrowingReason }
    },
    failures,
    stops,
    bind(sessionID: string, binding: Binding): () => void {
      bindings.set(sessionID, { ...binding, completedToolRounds: 0, firstSubmissionRound: null, submissionRejections: 0, checkpointReached: false, narrowingReason: "none", submitted: false })
      return () => { bindings.delete(sessionID) }
    },
  }
}

// A receipt contains only output already validated at tool acceptance. Keep the
// timeout status; downstream consumers independently validate its fixed sources.
export function salvagePhase(result: PhaseResult, runtime: Pick<RuntimeResult, "acceptedOutputs" | "acceptedOutputsCapped" | "submissions">,
  expected: { promptDigest: ReturnType<typeof hashText>; snapshot: Snapshot; phase: ReviewPhase["name"]; candidateIds: string[] }): PhaseResult {
  if (result.status !== "timeout") return result
  const { salvage: _prior, ...base } = result
  result = base
  if (!result.sessionID || runtime.acceptedOutputsCapped) return result
  const registrations = runtime.submissions.filter(({ sessionId }) => sessionId === result.sessionID)
  const registration = registrations[0]
  if (registrations.length !== 1 || !registration || registration.name !== result.name ||
    (registration.submission.kind !== "submitting" && registration.submission.kind !== "accepted") ||
    registration.submission.sessionId !== result.sessionID || registration.submission.promptDigest !== expected.promptDigest) return result
  const records = (runtime.acceptedOutputs ?? []).filter(({ sessionId }) => sessionId === result.sessionID)
  if (!records.length || records.some((record) => record.promptDigest !== expected.promptDigest || record.phase !== expected.phase ||
    JSON.stringify(record.snapshot) !== JSON.stringify(expected.snapshot) || JSON.stringify(record.candidateIds) !== JSON.stringify(expected.candidateIds))) return result
  const texts = new Set(records.map(({ text }) => text))
  if (new Set(records.map(({ callId }) => callId)).size !== records.length) return result
  if (texts.size !== 1) return { ...result, status: "failed", code: "model-format", error: "model submitted conflicting review results" }
  const text = records[0]!.text
  return { ...result, salvage: { kind: "accepted", sessionId: result.sessionID, promptDigest: expected.promptDigest,
    snapshot: expected.snapshot, candidateIds: expected.candidateIds, callIds: records.map(({ callId }) => callId), textDigest: hashText(text) } }
}

export function terminalRequestFailure(sessionId: string, records: RequestRecord[]): Failure["code"] | undefined {
  for (const record of records) {
    if (record.sessionId !== sessionId) continue
    if (record.failureClass === "content-filter") return "model-refusal"
    if (record.failureClass === "auth" || record.failureClass === "quota") return "model-auth"
    if (record.failureClass === "invalid-request") return "model-format"
  }
  return undefined
}

// The parent verifies the worker's existing receipt; it never creates a new
// receipt from untrusted accepted-output text.
export function verifySalvagedPhase(session: PhaseResult, runtime: Pick<RuntimeResult, "acceptedOutputs" | "acceptedOutputsCapped" | "submissions" | "requests">,
  expected: Parameters<typeof salvagePhase>[2]): string | undefined {
  if (session.status === "complete") return session.text
  if (session.status !== "timeout" || session.salvage?.kind !== "accepted") return undefined
  const salvage = session.salvage
  const registrations = runtime.submissions.filter(({ sessionId }) => sessionId === session.sessionID)
  const registration = registrations[0]
  const records = (runtime.acceptedOutputs ?? []).filter(({ sessionId }) => sessionId === session.sessionID)
  if (!session.sessionID || session.sessionID !== salvage.sessionId || runtime.acceptedOutputsCapped ||
    registrations.length !== 1 || !registration || registration.name !== session.name ||
    (registration.submission.kind !== "submitting" && registration.submission.kind !== "accepted") ||
    registration.submission.sessionId !== session.sessionID || registration.submission.promptDigest !== expected.promptDigest ||
    terminalRequestFailure(salvage.sessionId, runtime.requests.records) ||
    salvage.promptDigest !== expected.promptDigest ||
    JSON.stringify(salvage.snapshot) !== JSON.stringify(expected.snapshot) ||
    JSON.stringify(salvage.candidateIds) !== JSON.stringify(expected.candidateIds) ||
    !salvage.callIds.length || new Set(salvage.callIds).size !== salvage.callIds.length ||
    records.length !== salvage.callIds.length || new Set(records.map(({ callId }) => callId)).size !== records.length ||
    new Set(records.map(({ text }) => text)).size !== 1 || records.some((record) => !salvage.callIds.includes(record.callId) ||
      record.promptDigest !== expected.promptDigest || record.phase !== expected.phase ||
      JSON.stringify(record.snapshot) !== JSON.stringify(expected.snapshot) ||
      JSON.stringify(record.candidateIds) !== JSON.stringify(expected.candidateIds) || hashText(record.text) !== salvage.textDigest)) {
    throw new Error("accepted salvage receipt failed integrity verification")
  }
  return records[0]!.text
}

export function acceptedPhaseText(session: PhaseResult | undefined, runtime: Pick<RuntimeResult, "acceptedOutputs">): string | undefined {
  if (!session) return undefined
  if (session.status === "complete") return session.text
  if (session.status !== "timeout" || session.salvage?.kind !== "accepted" || session.sessionID !== session.salvage.sessionId) return undefined
  const salvage = session.salvage
  const records = (runtime.acceptedOutputs ?? []).filter((record) => record.sessionId === salvage.sessionId && salvage.callIds.includes(record.callId))
  if (!records.length || records.length !== new Set(salvage.callIds).size || records.some((record) => record.promptDigest !== salvage.promptDigest ||
    JSON.stringify(record.snapshot) !== JSON.stringify(salvage.snapshot) || JSON.stringify(record.candidateIds) !== JSON.stringify(salvage.candidateIds) || hashText(record.text) !== salvage.textDigest)) return undefined
  return records[0]!.text
}

export function collectReviewOutput(name: ReviewPhase["name"], assistants: Assistant[]) {
  const calls = assistants.flatMap((assistant) => assistant.content.flatMap((part) =>
    part.type === "tool" && isSubmissionTool(part.name) ? [part] : []))
  const trace: OutputSubmissionTrace = {
    records: calls.slice(0, 24).map((call) => {
      const state = call.state
      const raw = "input" in state ? JSON.stringify(state.input) : ""
      return {
        callID: call.id.slice(0, 256), tool: call.name.slice(0, 256),
        status: state.status === "completed" && state.metadata?.reviewAccepted === true ? "accepted" : state.status === "error" ? "rejected" : "incomplete",
        rawText: raw.slice(0, 8 * 1024), truncated: raw.length > 8 * 1024,
        ...(state.status === "error" ? { error: state.error.message.slice(0, 2_000) } : {}),
      }
    }),
    omitted: Math.max(0, calls.length - 24),
  }
  const failed = (error: string, rawText?: string) => ({ kind: "failed" as const, error, trace, rawText })
  if (calls.some((call) => call.name !== definitions[name].name)) return failed("result submission does not belong to this review phase")
  const accepted = calls.filter((call) => call.state.status === "completed" && call.state.metadata?.reviewAccepted === true)
  if (accepted.length === 0) {
    const last = calls.at(-1)?.state
    return failed(last?.status === "error" ? last.error.message : "model returned no accepted review result submission",
      last && "input" in last ? JSON.stringify(last.input).slice(0, 256 * 1024) : undefined)
  }
  const outputs = new Set(accepted.map((call) => {
    if (call.state.status !== "completed") throw new Error("accepted result submission must be completed")
    return JSON.stringify(definitions[name].schema.parse(call.state.input))
  }))
  if (outputs.size !== 1) return failed("model submitted conflicting review results")
  const text = outputs.values().next().value
  if (!text || Buffer.byteLength(text) > 256 * 1024) return failed("review output exceeds the phase output limit")
  return { kind: "complete" as const, text, trace }
}
