import type { Observation } from "./eval-contracts"
import { tokenCategories } from "./usage"

type Samples = readonly (number | null | undefined)[]
export function percentile(values: readonly number[], fraction: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!
}
export function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b)
  const half = Math.floor(sorted.length / 2)
  return !sorted.length ? null : sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2
}
export function p90(values: readonly number[]): number | null { return percentile(values, 0.9) }
export function summarize(values: Samples) {
  const present = values.filter((value): value is number => value != null)
  return { count: present.length, missing: values.length - present.length, sum: present.reduce((sum, value) => sum + value, 0), median: median(present), p90: p90(present) }
}

export function aggregateDiagnostics(observations: readonly (Observation | undefined)[]) {
  const evidence = observations.map(observation => observation?.diagnostics)
  const sessions = evidence.flatMap(row => row?.sessions ?? [])
  const traces = observations.flatMap(row => row?.traces ?? [])
  const byPhase = (key: "promptBytes" | "phaseDurationMs" | "submitOnlyTriggered" | "submissionRejections") => Object.fromEntries((["discover", "verify", "recheck"] as const).map(phase => [phase,
    summarize(evidence.flatMap(row => {
      const active = row?.sessions.filter(session => session.phase === phase) ?? []
      return active.length ? active.map(session => {
        const value = session[key]
        return typeof value === "boolean" ? session.toolRounds === null ? null : Number(value) : value
      }) : [null]
    })),
  ]))
  const omittedPathsByReason: Record<string, number> = {}
  for (const row of evidence) for (const [reason, count] of Object.entries(row?.omittedPathsByReason ?? {})) omittedPathsByReason[reason] = (omittedPathsByReason[reason] ?? 0) + count
  const streamTerminations = Object.fromEntries((["done", "eof", "canceled", "transport-error"] as const).map(kind => [kind, traces.filter(trace => trace.termination === kind).length]))
  const patchShare = summarize(evidence.map(row => row?.inlinePatchShare))
  const discoverySubmissionState = { empty: 0, nonempty: 0, failed: 0 }
  for (const row of evidence) discoverySubmissionState[row?.discoverySubmissionState ?? "failed"]++
  const count = (key: "checkpointTriggered" | "submitOnlyTriggered") => sessions.filter(session => session[key]).length
  return {
    scheduled: observations.length,
    repoFileCount: summarize(evidence.map(row => row?.repoFileCount)),
    admittedSnapshotBytes: summarize(evidence.map(row => row?.admittedSnapshotBytes)),
    omittedPathsByReason,
    promptBytesByPhase: byPhase("promptBytes"),
    inlinePatchShare: { mean: patchShare.count ? patchShare.sum / patchShare.count : null, missing: patchShare.missing },
    toolRoundsBySession: summarize(sessions.map(session => session.toolRounds)),
    duplicateCallsBlocked: summarize(evidence.map(row => row?.duplicateCallsBlocked)),
    checkpointTriggered: count("checkpointTriggered"), submitOnlyTriggered: count("submitOnlyTriggered"),
    submitOnlyTriggeredByPhase: byPhase("submitOnlyTriggered"),
    submissionRejectionsByPhase: byPhase("submissionRejections"),
    firstSubmissionRound: summarize(sessions.map(session => session.firstSubmissionRound)),
    submissionRejections: summarize(sessions.map(session => session.submissionRejections)),
    logicalCalls: summarize(evidence.map(row => row?.logicalCalls)), wireAttempts: summarize(evidence.map(row => row?.wireAttempts)),
    firstDecodedEventMs: summarize(traces.map(trace => trace.firstDecodedEventMs)), doneMs: summarize(traces.map(trace => trace.doneMs)), streamEofMs: summarize(traces.map(trace => trace.streamEofMs)),
    streamTerminations: traces.length ? streamTerminations : null,
    phaseDurationMs: byPhase("phaseDurationMs"),
    tokenUsage: Object.fromEntries(tokenCategories.map(key => [key, observations.reduce((total, observation) => {
      const usage = observation?.usage
      const known = usage?.kind === "known" ? usage : usage?.settled
      return { sum: total.sum + (known?.[key] ?? 0), missing: total.missing + (known?.missing[key] ?? 1) }
    }, { sum: 0, missing: 0 })])),
    discoverySubmissionState,
    strictCompletionRate: observations.length ? observations.filter(row => row?.status === "complete").length / observations.length : null,
    simulatedPublicationAdmitted: evidence.filter(row => row?.simulatedPublicationAdmitted).length,
  }
}
