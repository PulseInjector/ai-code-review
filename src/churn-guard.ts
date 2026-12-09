import { z } from "zod"
import type { CommentObservation } from "./github"
import type { Trigger } from "./pr-contracts"

export const automaticFollowUpLimitSchema = z.string().regex(/^(?:0|[1-9][0-9]?)$/u)
  .transform(Number).pipe(z.int().min(0).max(20))

type Allowance = { used: number; totalAllowed: number }
export type AdmissionDecision = Allowance & (
  | { kind: "admit"; basis: "active-trigger" | "same-run-rerun" | "no-prior-limit" | "allowance" }
  | { kind: "pause"; reason: "quota-reached" }
  | { kind: "ignore"; reason: "not-pr-comment" | "bot-author" | "command-mismatch" | "unauthorized-actor" }
)

export function decideAutomaticAdmission(input: {
  trigger: Trigger; attempt: number; followUpLimit: number; previousComment: CommentObservation
}): AdmissionDecision {
  const allowance = { used: input.previousComment.kind === "valid" ? input.previousComment.state.consecutiveUnconvergedAutoRuns : 0,
    totalAllowed: input.followUpLimit + 1 }
  if (input.trigger.kind !== "pull-request" || input.trigger.action !== "synchronize") return { kind: "admit", basis: "active-trigger", ...allowance }
  if (input.attempt > 1) return { kind: "admit", basis: "same-run-rerun", ...allowance }
  if (input.previousComment.kind !== "valid") return { kind: "admit", basis: "no-prior-limit", ...allowance }
  return allowance.used >= allowance.totalAllowed
    ? { kind: "pause", reason: "quota-reached", ...allowance }
    : { kind: "admit", basis: "allowance", ...allowance }
}

export function nextUnconvergedAutoRuns(input: {
  priorCount: number; trigger: Trigger; resultStatus: "complete" | "partial" | "failed" | "skipped";
  openFindingCount: number; sameRun: boolean
}): number {
  if (input.resultStatus === "complete" && input.openFindingCount === 0) return 0
  if (input.resultStatus === "skipped" || input.trigger.kind !== "pull-request" || input.sameRun) return input.priorCount
  return Math.min(Number.MAX_SAFE_INTEGER, input.priorCount + 1)
}

export function admissionNotice(decision: AdmissionDecision): string {
  if (decision.kind === "pause") return `Automatic AI review paused: ${decision.used}/${decision.totalAllowed} consecutive unconverged runs. Comment \`/ai-review\` on this PR or use \`workflow_dispatch\` to review actively. A complete review with no open findings resets the allowance.\n`
  if (decision.kind === "ignore") return `AI review ignored this event: ${decision.reason}. No review or comment publication was performed.\n`
  return ""
}
