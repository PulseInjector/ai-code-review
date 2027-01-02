import { emptyUsage, describeUsage } from "./usage"
import { deriveSkip } from "./coverage"
import { writeFilesBefore } from "./budget"
import type { PrReviewResult } from "./pr-contracts"
import { join } from "node:path"
import { canonicalizeCandidates, deriveKeepPublication, deriveReviewStatus, reviewResultSchema, type Candidate, type ReviewResult, type Verification } from "./contracts"
import type { ContextManifest } from "./context"
import type { DiscoveryVerificationResult } from "./discovery"
import type { RuntimeResult } from "./runtime/contracts"
import { findingSummary } from "./finding-report"

export type RunArtifacts = {
  result: ReviewResult
  markdown: string
}

const escapeMarkdown = (text: string) => text.replace(/\r?\n/gu, " ").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/[\\`*_{}\[\]()#!|]/gu, "\\$&")

function reference(reference: Candidate["changeLocation"]): string {
  const target = `material/${reference.side}/${reference.path.split("/").map(encodeURIComponent).join("/")}#L${reference.startLine}`
  return `[${escapeMarkdown(`${reference.path}:${reference.startLine}-${reference.endLine}`)}](${target}) (${reference.side})`
}

function sourceBlock(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/gu) ?? []).map((run) => run.length))
  const fence = "`".repeat(longest + 1)
  return `${fence}\n${text}\n${fence}`
}

export function renderMarkdown(result: ReviewResult | PrReviewResult): string {
  const lines = [
    "# Code review", "", `Status: **${result.status}**`, "",
    `Snapshot: base \`${result.snapshot.baseSha}\`, head \`${result.snapshot.headSha}\`, merge base \`${result.snapshot.mergeBaseSha}\`.`, "",
    "## Findings", "",
  ]
  if ("followUp" in result) {
    lines.push(...findingSummary(result.followUp.findings, escapeMarkdown), "",
      `Due IDs: ${result.followUp.due.join(", ") || "none"}.`,
      `Conclusive IDs: ${result.followUp.rechecks.filter(({ code }) => code.kind !== "unknown").map(({ findingId }) => findingId).join(", ") || "none"}.`,
      `Unknown IDs: ${result.followUp.rechecks.filter(({ code }) => code.kind === "unknown").map(({ findingId }) => findingId).join(", ") || "none"}.`, "")
    for (const rejected of result.followUp.feedback.rejections) lines.push(`Rejected feedback ${rejected.commentId}: ${escapeMarkdown(rejected.reason)}.`)
  }
  if (result.skip) lines.push(`Review skipped: ${result.skip.reason}. No clean-review claim.`, "")
  else if (result.issues.length === 0) lines.push("No new verified findings.", "")
  if (result.scope !== null) lines.push(`Discovery range: ${result.scope.fromSha}..${result.scope.toSha} (${result.scope.kind}${result.scope.kind === "full" ? `; ${result.scope.fallbackReason}` : ""}).`,
    result.scope.diagnostics.length > 1 ? `Other fallback conditions: ${result.scope.diagnostics.slice(1).join(", ")}.` : "No additional fallback conditions.",
    `Review fingerprint: ${result.scope.reviewFingerprint}.`, `Prior checkpoint: ${result.scope.priorCheckpointHead ?? "none"}.`, "")
  for (const [index, { candidate, verification }] of result.issues.entries()) {
    lines.push(`### ${index + 1}. ${escapeMarkdown(candidate.consequence)}`, "", `- Trigger: ${escapeMarkdown(candidate.trigger)}`,
      `- Root cause: ${escapeMarkdown(candidate.rootCause)}`, `- Change: ${reference(candidate.changeLocation)}`,
      `- Verification: ${escapeMarkdown(verification.reason)}`, "", "Evidence:", "")
    const seen = new Set<string>()
    for (const evidence of [candidate.changeLocation, ...candidate.citations, ...verification.evidence]) {
      const key = JSON.stringify(evidence)
      if (seen.has(key)) continue
      seen.add(key)
      lines.push(reference(evidence), "", sourceBlock(evidence.excerpt), "")
    }
    const external = [...(candidate.externalCitations ?? []), ...(verification.externalEvidence ?? [])]
    const labels = [...new Set(external.map(({ sourceId, startLine, endLine }) => escapeMarkdown(sourceId + ":" + startLine + "–" + endLine)))]
    if (labels.length > 0) lines.push("External evidence: " + labels.slice(0, 3).join(", ") + (labels.length > 3 ? ", …" : "") + ".")
    lines.push("")
  }
  lines.push("## Coverage", "", `Included paths: ${result.coverage.includedPaths.length}.`,
    `Excluded paths: ${result.coverage.excludedPaths.map(({ path, ruleId }) => `${escapeMarkdown(path)} (${escapeMarkdown(ruleId)})`).join(", ") || "none"}.`,
    `Incomplete paths: ${result.coverage.incompletePaths.map(({ path, reason }) => `${escapeMarkdown(path)} (${reason})`).join(", ") || "none"}.`,
    `Unverified candidates: ${result.coverage.unverifiedCandidateIds.length ? result.coverage.unverifiedCandidateIds.join(", ") : "none"}.`,
    `Unpublished verified candidates: ${result.coverage.unpublishedCandidateIds.length ? result.coverage.unpublishedCandidateIds.join(", ") : "none"}.`, "")
  for (const note of result.coverage.notes) lines.push(`- ${escapeMarkdown(note)}`)
  lines.push("", "## Run", "", `Duration: ${result.durationMs} ms.`,
    `Token usage: ${describeUsage(result.usage)}.`,
    `Run ID: \`${result.runId}\`.`, `Program: \`${result.versions.program}\`; SDK: \`${result.versions.sdk}\`.`,
    `Config: \`${result.versions.config}\`; prompts: \`${result.versions.discoverPrompt}\`, \`${result.versions.verifyPrompt}\`.`, "")
  for (const error of result.stageErrors) lines.push(`- ${error.stage} (${error.code}): ${escapeMarkdown(error.message)}`)
  return `${lines.join("\n")}\n`
}

export function createRunArtifacts(options: {
  context: ContextManifest
  discovery?: DiscoveryVerificationResult
  runId: string
  durationMs: number
  runtime?: RuntimeResult
  candidates?: Candidate[]
  verifications?: Verification[]
  promptVersions?: DiscoveryVerificationResult["versions"]
  salvagedPartial?: boolean
  merge?: DiscoveryVerificationResult["merge"]
  error?: { stage: ReviewResult["stageErrors"][number]["stage"]; message: string }
  programVersion: string
  sdkVersion: string
  configHash: string
}): RunArtifacts {
  const { context, discovery, runId, durationMs } = options
  const runtime = discovery?.runtime ?? options.runtime
  const merge = discovery?.merge ?? options.merge
  const retained = options.salvagedPartial ? deriveKeepPublication(options.candidates ?? [], options.verifications ?? []) : undefined
  const issues = discovery?.issues ?? retained?.published ?? []
  const acceptedKeepIds = new Set((discovery?.verifications ?? (options.salvagedPartial ? options.verifications : undefined) ?? [])
    .filter((verification) => verification.decision !== "unknown")
    .map((verification) => verification.candidateId))
  const unverifiedCandidateIds = discovery === undefined
    ? (options.candidates ?? []).filter(({ id }) => !acceptedKeepIds.has(id)).map(({ id }) => id)
    : discovery.candidates.filter(({ id }) => !acceptedKeepIds.has(id)).map(({ id }) => id)
  const notes = [
    ...(context.status === "partial" ? ["Prepared snapshot has omitted paths."] : []),
    ...context.coverage.incompletePaths.map(({ path, reason }) => `${path}: ${reason}.`),
    ...(discovery?.unknownCandidateIds.length ? [`Verification was inconclusive for: ${discovery.unknownCandidateIds.join(", ")}.`] : []),
    ...(discovery?.unreportedCandidateIds.length ? [`Verified findings exceeded the publication limit: ${discovery.unreportedCandidateIds.join(", ")}.`] : []),
    ...(merge?.incompleteRoles.map(({ role, cause }) => `Specialist ${role} was incomplete: ${cause}.`) ?? []),
    ...(merge?.dispositions.some(({ kind }) => kind === "candidate-cap") ? ["Specialist discovery exceeded the eight-candidate admission cap."] : []),
    ...(runtime?.readBudget.records.filter((record) => record.pending).map((record) => `Uncovered tool request: ${record.tool} ${record.path}${record.nextOffset ? `; next offset ${record.nextOffset}` : ""}.`) ?? []),
    ...(runtime?.readBudget.exhausted ? ["The tool read budget was exhausted."] : []),
  ]
  const stageErrors = options.error ? [{ stage: options.error.stage, code: "review-failed", message: options.error.message.slice(0, 2_000) }] : []
  if (context.changes.length === 0 && !discovery) notes.push("No changes between the merge base and head; model sessions were skipped.")
  else if (!discovery && !context.changes.some(({ included }) => included)) notes.push("No changed files could be included; model sessions were skipped.")
  const incompletePaths = [...context.coverage.incompletePaths]
  for (const record of runtime?.readBudget.records.filter(({ pending }) => pending) ?? []) {
    const path = context.files.find((file) => record.path.endsWith(`/${file.side}/${file.path}`))?.path
    if (path && !incompletePaths.some((entry) => entry.path === path)) incompletePaths.push({ path, reason: "runtime-limit" })
  }
  if (merge?.incompleteRoles.length || merge?.dispositions.some(({ kind }) => kind === "candidate-cap")) incompletePaths.push({ path: "runtime/discovery", reason: "unfinished" })
  if (runtime?.readBudget.exhausted || runtime?.readBudget.records.some(({ pending }) => pending) && incompletePaths.length === context.coverage.incompletePaths.length) incompletePaths.push({ path: "runtime/tool-pages", reason: "runtime-limit" })
  const excludedPaths = context.coverage.excludedPaths.filter(({ path }) => !incompletePaths.some((entry) => entry.path === path))
  const skip = options.error || discovery ? null : deriveSkip({ changedCount: context.changes.length, admittedCount: context.changes.filter(({ included }) => included).length, incompleteCount: incompletePaths.length })
  const status: ReviewResult["status"] = options.salvagedPartial ? "partial" : options.error ? "failed" : skip ? "skipped"
    : deriveReviewStatus({ coverage: { incompletePaths, unverifiedCandidateIds, unpublishedCandidateIds: discovery?.unreportedCandidateIds ?? [] }, stageErrors }, runtime?.readBudget.records.filter(({ pending }) => pending).length ?? 0)
  const result = reviewResultSchema.parse({
    runId,
    snapshot: context.snapshot,
    scope: context.scope,
    status,
    skip,
    issues: status === "failed" ? [] : issues,
    coverage: {
      includedPaths: context.coverage.includedPaths.filter((path) => !incompletePaths.some((entry) => entry.path === path)),
      excludedPaths,
      incompletePaths,
      unverifiedCandidateIds,
      unpublishedCandidateIds: discovery?.unreportedCandidateIds ?? retained?.unpublishedCandidateIds ?? [],
      notes: notes.map((note) => note.slice(0, 2_000)),
    },
    stageErrors,
    usage: runtime?.usage ?? (!options.error && !discovery ? emptyUsage() : { kind: "unknown", reason: "model run did not produce settled usage" }),
    versions: {
      program: options.programVersion,
      sdk: options.sdkVersion,
      config: options.configHash,
      discoverPrompt: discovery?.versions.discoverPrompt ?? options.promptVersions?.discoverPrompt ?? "unavailable",
      verifyPrompt: discovery?.versions.verifyPrompt ?? options.promptVersions?.verifyPrompt ?? "unavailable",
    },
    durationMs,
  })
  return { result, markdown: renderMarkdown(result) }
}

export async function writeRunArtifacts(runDirectory: string, result: ReviewResult | PrReviewResult, options: {
  discovery?: DiscoveryVerificationResult; runtime?: RuntimeResult; candidates?: Candidate[]; verifications?: Verification[]; merge?: DiscoveryVerificationResult["merge"];
  timing: { startedAt: string; deadline: string; preparationMs: number; analysisMs: number; attemptStartedAt?: string }
  finalDeadline: number
  files: Array<[string, string]>
}): Promise<boolean> {
  const runtime = options.discovery?.runtime ?? options.runtime
  const discoveryIds = new Set([...(runtime?.sessions.filter(({ name }) => name === "discover" || name.startsWith("discover-")).flatMap(({ sessionID }) => sessionID ? [sessionID] : []) ?? []), ...(runtime?.submissions.filter(({ name }) => name === "discover" || name.startsWith("discover-")).map(({ sessionId }) => sessionId) ?? [])])
  const discoveryReadBytes = runtime?.readBudget.records.filter(({ sessionID }) => discoveryIds.has(sessionID)).reduce((sum, { returnedBytes }) => sum + returnedBytes, 0) ?? 0
  const verificationReadBytes = Math.max(0, (runtime?.readBudget.consumedBytes ?? 0) - discoveryReadBytes)
  const requestEvidence = {
    requests: runtime?.requests ?? { records: [], capped: false, unavailable: true },
    submissions: runtime?.submissions ?? [],
    phaseDeadlines: runtime?.phaseDeadlines ?? null,
    checkpointSequence: runtime?.checkpointSequence ?? 0,
    traces: runtime?.traces ?? [],
  }
  const writes: Array<[string, string]> = [
    ...options.files,
    ["report.md", renderMarkdown(result)],
    ["coverage.json", `${JSON.stringify(result.coverage, null, 2)}\n`],
    ["timing.json", `${JSON.stringify({ ...options.timing, durationMs: result.durationMs, wallMs: result.durationMs, sessionWorkMs: runtime?.sessions.reduce((sum, session) => sum + (session.durationMs ?? 0), 0) ?? 0, phases: runtime?.sessions.map(({ name, durationMs }) => ({ name, durationMs: durationMs ?? null })) ?? [] }, null, 2)}\n`],
    ["versions.json", `${JSON.stringify(result.versions, null, 2)}\n`],
    ["discovery-merge.json", `${JSON.stringify(options.discovery?.merge ?? options.merge ?? null, null, 2)}\n`],
    ["candidates.json", `${JSON.stringify(options.discovery?.candidates ?? options.candidates ?? [], null, 2)}\n`],
    ["candidate-identities.json", `${JSON.stringify(canonicalizeCandidates((options.discovery?.merge ?? options.merge)?.rawCandidates ?? options.discovery?.candidates ?? options.candidates ?? [], result.snapshot).occurrences, null, 2)}\n`],
    ["verifications.json", `${JSON.stringify(options.discovery?.verifications ?? options.verifications ?? [], null, 2)}\n`],
    ["tool-trace.json", `${JSON.stringify({ ...(runtime?.readBudget ?? { records: [], unavailable: true }), discoveryReadBytes, verificationReadBytes, ...requestEvidence }, null, 2)}\n`],
    // The request ledger is trace evidence: no request that reached the policy hooks is dropped,
    // and the cap that stopped further requests is recorded instead of hidden.
    ["runtime-evidence.json", `${JSON.stringify({ acceptedOutputs: runtime?.acceptedOutputs ?? [], acceptedOutputsCapped: runtime?.acceptedOutputsCapped ?? false, breakerPolicy: runtime?.breakerPolicy ?? null, breakerEvents: runtime?.breakerEvents ?? [], breakerEventsCapped: runtime?.breakerEventsCapped ?? false }, null, 2)}\n`],
    ["requests.json", `${JSON.stringify(requestEvidence, null, 2)}\n`],
    ["sessions.json", `${JSON.stringify(runtime?.sessions ?? [], null, 2)}\n`],
    ["usage.json", `${JSON.stringify({ ...result.usage, phases: runtime?.sessions.map(({ name, modelId, usage }) => ({ phase: name, modelId: modelId ?? null, usage })) ?? [] }, null, 2)}\n`],
    ["cleanup.json", `${JSON.stringify(runtime?.cleanup ?? { hostClosed: false, forced: false, notStarted: true }, null, 2)}\n`],
    ["result.json", `${JSON.stringify(result, null, 2)}\n`],
  ]
  return writeFilesBefore(writes.map(([name, content]) => [join(runDirectory, name), content]), options.finalDeadline)
}
