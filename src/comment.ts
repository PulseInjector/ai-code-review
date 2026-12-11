import { describeUsage } from "./usage"
import { redactFloor } from "./redact"
import { createHash } from "node:crypto"
import { canonicalJson, runUrl } from "./canonical-json"
export { canonicalJson, compareExecutions, runUrl } from "./canonical-json"
import type { CodeReference } from "./contracts"
import { digestSchema, gitShaSchema, type Sha256 } from "./identity"
import type { PullRequestIdentity } from "./pr-contracts"
import { findingSummary } from "./finding-report"

export const PRODUCT_MARKER = "ai-code-review:v1"
export const PRODUCT_BOT_POLICY = Object.freeze({ id: "41898282", login: "github-actions[bot]", type: "Bot" })
const STATE_TOKEN = "ai-code-review-state:v1"
export const STATE_BYTE_LIMIT = 16_384
export const ENCODED_STATE_BYTE_LIMIT = 21_848
export const VISIBLE_BYTE_LIMIT = 32_000
export const COMMENT_BYTE_LIMIT = 60_000
export const COMMENT_CODE_POINT_LIMIT = 40_000

export class CommentCapacityError extends Error {}

export function assertCommentCapacity(body: string): void {
  const bytes = Buffer.byteLength(body)
  const codePoints = Array.from(body).length
  if (bytes > COMMENT_BYTE_LIMIT || codePoints > COMMENT_CODE_POINT_LIMIT) {
    throw new CommentCapacityError(`comment exceeds capacity: ${codePoints}/${COMMENT_CODE_POINT_LIMIT} code points, ${bytes}/${COMMENT_BYTE_LIMIT} UTF-8 bytes`)
  }
}

export { commentStateSchema, type CommentState, type ReportSummary, type CommentFreshness } from "./state"
import { commentStateSchema, type CommentState } from "./state"

export function markerLine(identity: PullRequestIdentity): string {
  return `<!-- ${PRODUCT_MARKER} repo=${identity.repositoryId} pr=${identity.pr} -->`
}

export function encodeStateBlock(state: CommentState): string {
  const bytes = Buffer.from(canonicalJson(commentStateSchema.parse(state)), "utf8")
  if (bytes.byteLength > STATE_BYTE_LIMIT) throw new CommentCapacityError("comment state exceeds 16 KiB")
  const encoded = bytes.toString("base64")
  if (encoded.length > ENCODED_STATE_BYTE_LIMIT) throw new CommentCapacityError("encoded comment state exceeds its cap")
  return [`<!-- ${STATE_TOKEN}`, encoded, "-->"].join("\n")
}

export function parseStateBlock(body: string, identity?: PullRequestIdentity): CommentState {
  assertCommentCapacity(body)
  if (body.split(PRODUCT_MARKER).length !== 2 || body.split(STATE_TOKEN).length !== 2) throw new Error("comment must contain exactly one marker and state block")
  const match = /\n<!-- ai-code-review-state:v1\n([A-Za-z0-9+/]+={0,2})\n-->$/u.exec(body)
  if (match === null || !body.endsWith(match[0])) throw new Error("comment state block must be canonical and final")
  const encoded = match[1]!
  if (encoded.length > ENCODED_STATE_BYTE_LIMIT) throw new Error("decoded state exceeds its byte cap")
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.byteLength > STATE_BYTE_LIMIT || bytes.toString("base64") !== encoded) throw new Error("state is not canonical padded base64")
  const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const state = commentStateSchema.parse(JSON.parse(json))
  if (canonicalJson(state) !== json) throw new Error("state JSON must be canonical")
  if (body.split("\n", 1)[0] !== markerLine(state.identity)) throw new Error("state identity differs from marker")
  if (identity !== undefined && canonicalJson(state.identity) !== canonicalJson(identity)) throw new Error("comment identity differs from requested PR")
  if (Buffer.byteLength(body.slice(0, match.index).replace(/\n$/u, "")) > VISIBLE_BYTE_LIMIT) throw new Error("visible comment exceeds its byte cap")
  return state
}

export function canRebuildOwnedComment(body: string, identity: PullRequestIdentity, duplicateIds: readonly string[]): boolean {
  if (duplicateIds.length || body.split("\n", 1)[0] !== markerLine(identity) || body.split(PRODUCT_MARKER).length !== 2 || body.split(STATE_TOKEN).length > 2) return false
  try { assertCommentCapacity(body) } catch { return false }
  // A missing or corrupt block can be rebuilt, but readable unsupported or foreign state cannot.
  const match = /<!-- ai-code-review-state:v1\n([A-Za-z0-9+/]+={0,2})\n-->/u.exec(body)
  if (match === null) return !body.includes(STATE_TOKEN) && !/ai-code-review-state:(?!v1(?:\s|$))/u.test(body)
  const encoded = match[1]!
  if (encoded.length > ENCODED_STATE_BYTE_LIMIT) return false
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.byteLength > STATE_BYTE_LIMIT || bytes.toString("base64") !== encoded) return false
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    if (typeof value !== "object" || value === null || !("schemaVersion" in value) || value.schemaVersion !== 4 || !("identity" in value)) return false
    return canonicalJson(value.identity) === canonicalJson(identity)
  } catch { return true }
}

export function sanitizeCommentText(value: string): string {
  const text = redactFloor(value).replaceAll("<!--", "<! -").replaceAll(PRODUCT_MARKER, "ai-code-review (marker removed)")
    .replaceAll(STATE_TOKEN, "ai-code-review-state (marker removed)").replace(/\r\n?/gu, "\n").replace(/\n/gu, " ")
  return Array.from(text, (char) => {
    const code = char.codePointAt(0)!
    return code >= 33 && code <= 47 || code >= 58 && code <= 64 || code >= 91 && code <= 96 || code >= 123 && code <= 126 ? `&#${code};` : char
  }).join("")
}

export function truncateSummary(value: string, limit: number): { text: string; summarized: boolean } {
  const normalized = value.replace(/\r\n?/gu, "\n")
  if (normalized.length <= limit) return { text: normalized, summarized: false }
  if (limit === 0) return { text: "", summarized: true }
  let end = Math.max(0, limit - 1)
  if (end > 0 && /[\uD800-\uDBFF]/u.test(normalized[end - 1]!) && /[\uDC00-\uDFFF]/u.test(normalized[end]!)) end -= 1
  return { text: `${normalized.slice(0, end)}…`, summarized: true }
}

export function referenceDigest(reference: CodeReference): Sha256 {
  return digestSchema.parse(createHash("sha256").update(canonicalJson(reference)).digest("hex"))
}

function visibleBody(state: CommentState): string {
  const published = state.lastAttempt
  const lines = [markerLine(state.identity), "", "## AI code review", "", `Repository: ${sanitizeCommentText(state.identity.repository)}. PR ${state.identity.pr}.`, ""]
  if (state.lastReport?.scope.fallbackReason === "no-checkpoint" || state.lastReport?.scope.fallbackReason === "state-rebuilt" || state.lastReport === null && state.lastCompleteSnapshot === null) lines.push(state.rebuildReceipt === null
    ? "Previous finding IDs and decisions are unavailable: no saved state was found (first use or deleted comment)."
    : "Saved state was damaged. This review starts a new finding generation; previous IDs and decisions are unavailable.", "")
  if (published.status === "failed") {
    lines.push("Review failed. This run has no usable report.", `Failure: ${sanitizeCommentText(published.failure.message)}`)
  } else if (published.status === "skipped") lines.push(`Review skipped. Reason: ${sanitizeCommentText(published.skipReason)}.`)
  else if (published.status === "partial") lines.push(state.lastReport?.issues.length === 0 ? "Partial review. No verified findings in the completed work." : "Partial review. Verified findings in the completed work follow.")
  else lines.push(state.lastReport?.issues.length === 0 ? "Complete review. No new verified findings." : "Complete review. Verified findings follow.")
  const freshness = published.freshness
  if (freshness.kind === "stale") lines.push("", `**Stale review. ${freshness.reason}.**`, `Observed base: ${freshness.observedBase}. Observed head: ${freshness.observedHead}.`)
  if (freshness.kind === "unconfirmed") lines.push("", "**Freshness unconfirmed. The post-write PR check was unavailable.**")
  if (freshness.kind === "not-reviewed") lines.push("", "This run did not review the current PR.")
  if (published.snapshot !== null) lines.push("", `Covered base: ${published.snapshot.baseSha}. Covered head: ${published.snapshot.headSha}.`)
  lines.push("", `[Run ${published.execution.workflowRunId}, attempt ${published.execution.attempt}](${runUrl(state.identity, published.execution)})`)
  if (state.consecutiveUnconvergedAutoRuns > 0) lines.push("", `Consecutive unconverged automatic runs: ${state.consecutiveUnconvergedAutoRuns}. Opt-in synchronize reviews pause when the configured automatic-follow-up allowance is reached. Comment \`/ai-review\` or use \`workflow_dispatch\` for active follow-up. A complete review with no open findings resets the allowance.`)
  if (state.duplicateCommentIds.length > 0 || state.additionalDuplicateCount > 0) lines.push("", `Warning: duplicate bot comments ${state.duplicateCommentIds.join(", ")}${state.additionalDuplicateCount > 0 ? ` and ${state.additionalDuplicateCount} more` : ""}.`)
  const report = state.lastReport
  if (report !== null) {
    if (published.status === "failed" || published.status === "skipped") lines.push("", "### Last usable report", "", `Retained ${report.status} report. Covered base: ${report.snapshot.baseSha}. Covered head: ${report.snapshot.headSha}.`, `[Report run ${report.execution.workflowRunId}, attempt ${report.execution.attempt}](${runUrl(state.identity, report.execution)})`)
    for (const issue of report.issues) {
      lines.push("", `### ${issue.ordinal}. Finding${issue.findingId === null ? "" : ` ${issue.findingId}`}${issue.summarized ? " (summarized)" : ""}`, `Trigger: ${sanitizeCommentText(issue.trigger) || "…"}`, `Consequence: ${sanitizeCommentText(issue.consequence) || "…"}`, `Root cause: ${sanitizeCommentText(issue.rootCause) || "…"}`, `Verification: ${sanitizeCommentText(issue.verification) || "…"}`)
      const location = issue.location
      if (location.kind === "artifact") lines.push(`Citation: [full citation in run artifacts](${runUrl(state.identity, report.execution)}) (SHA-256 ${location.referenceDigest}).`)
      else {
        const sha = location.side === "head" ? report.snapshot.headSha : report.snapshot.mergeBaseSha
        const path = location.path.split("/").map((segment) => encodeURIComponent(segment).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join("/")
        lines.push(`Citation: [${sanitizeCommentText(location.path)}:${location.startLine}-${location.endLine} (${location.side})](https://github.com/${state.identity.repository}/blob/${sha}/${path}#L${location.startLine}-L${location.endLine}).`)
      }
    }
    lines.push("", `Coverage: ${report.coverage.included} included, ${report.coverage.excluded} excluded, ${report.coverage.incomplete} incomplete, ${report.coverage.unverified} unverified, ${report.coverage.unpublished} unpublished.`, `Usage: ${describeUsage(report.usage)}.`, `Duration: ${report.durationMs} ms.`)
    if (report.summarized) lines.push("", `Summarized. [Full report and evidence in run artifacts](${runUrl(state.identity, report.execution)}).`)
  }
  if (state.findings.length > 0) {
    lines.push("", ...findingSummary(state.findings, sanitizeCommentText))
  }
  const followUp = state.lastReport?.followUp
  if (followUp) {
    lines.push("", `Due IDs: ${followUp.due.join(", ") || "none"}.`, `Conclusive IDs: ${followUp.conclusive.join(", ") || "none"}.`, `Unknown IDs: ${followUp.unknown.join(", ") || "none"}.`)
    for (const rejected of followUp.rejections) lines.push(`Rejected feedback ${rejected.commentId}: ${sanitizeCommentText(rejected.reason)}.`)
  }
  if (state.lastReport !== null) {
    const scope = state.lastReport.scope
    lines.push("", `Discovery range: ${scope.fromSha}..${scope.toSha} (${scope.kind}${scope.kind === "full" ? `; ${scope.fallbackReason}` : ""}).`,
      scope.diagnostics.length > 1 ? `Other fallback conditions: ${scope.diagnostics.slice(1).join(", ")}.` : "No additional fallback conditions.",
      `Review fingerprint: ${scope.reviewFingerprint}.`, `Prior checkpoint: ${scope.priorCheckpointHead ?? "none"}.`)
  }
  return lines.join("\n")
}

export function renderComment(state: CommentState, references: ReadonlyMap<number, CodeReference> = new Map(), options: { preserveReport?: boolean } = {}): { state: CommentState; body: string } {
  const bounded = commentStateSchema.parse(state)
  // A later stale annotation must fit without changing the already published report summary.
  const fits = () => {
    const stale: CommentState = { ...bounded, lastAttempt: { ...bounded.lastAttempt, freshness: {
      kind: "stale", observedBase: gitShaSchema.parse("f".repeat(40)), observedHead: gitShaSchema.parse("f".repeat(40)), reason: "base-and-head-changed",
    } } }
    return [bounded, stale].every((candidate) => {
      if (Buffer.byteLength(canonicalJson(candidate)) > STATE_BYTE_LIMIT || Buffer.byteLength(visibleBody(candidate)) > VISIBLE_BYTE_LIMIT) return false
      try { assertCommentCapacity(`${visibleBody(candidate)}\n\n${encodeStateBlock(candidate)}`); return true } catch (error) {
        if (error instanceof CommentCapacityError) return false
        throw error
      }
    })
  }
  const report = bounded.lastReport
  if (!options.preserveReport && report !== null && (bounded.lastAttempt.status === "complete" || bounded.lastAttempt.status === "partial")) {
    for (const limit of [240, 120, 60, 0]) {
      for (const issue of [...report.issues].reverse()) {
        for (const field of ["verification", "rootCause", "trigger", "consequence"] as const) {
          if (limit !== 240 && fits()) break
          const trimmed = truncateSummary(issue[field], limit)
          issue[field] = trimmed.text
          issue.summarized ||= trimmed.summarized
          report.summarized ||= trimmed.summarized
        }
      }
      if (fits()) break
    }
    if (!fits()) {
      for (const issue of [...report.issues].reverse()) {
        if (issue.location.kind === "inline") {
          const reference = references.get(issue.ordinal)
          if (reference === undefined) throw new Error("a full original reference is required to summarize an oversized citation")
          issue.location = { kind: "artifact", referenceDigest: referenceDigest(reference) }
          issue.summarized = true
          report.summarized = true
        }
        if (fits()) break
      }
    }
  }
  if (!fits()) throw new CommentCapacityError("the minimal comment state exceeds its publication capacity (40,000 code points, 60,000 bytes, 16 KiB state, 32,000 visible bytes)")
  const visible = visibleBody(bounded)
  const body = `${visible}\n\n${encodeStateBlock(bounded)}`
  assertCommentCapacity(body)
  return { state: bounded, body }
}

export function renderCommentBody(state: CommentState): string {
  return renderComment(state).body
}

type ScannableComment = { id: string; authorId: string; authorLogin: string; authorType: string; body: string }
export function scanProductComments<T extends ScannableComment>(comments: readonly T[], identity: PullRequestIdentity): { canonical: T | null; duplicates: T[]; humanMarkerIds: string[] } {
  const owned: T[] = []
  const humanMarkerIds: string[] = []
  for (const comment of comments) {
    if (comment.body.split("\n", 1)[0] !== markerLine(identity)) continue
    if (comment.authorId === PRODUCT_BOT_POLICY.id && comment.authorLogin === PRODUCT_BOT_POLICY.login && comment.authorType === PRODUCT_BOT_POLICY.type) owned.push(comment)
    else humanMarkerIds.push(comment.id)
  }
  owned.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0)
  return { canonical: owned[0] ?? null, duplicates: owned.slice(1), humanMarkerIds }
}
