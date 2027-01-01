import { z } from "zod"
import { codeReferenceSchema, snapshotSchema, verifiedIssueSchema, publicationIssueSchema, splitLines, type Snapshot } from "./contracts"
import { findingIdSchema, findingSchema, validatedRecheckSchema, isCurrentExternalBinding, type Finding, type ValidatedRecheck } from "./finding"
import { canonicalJson, compareInstants } from "./canonical-json"
import { CitationError, validateReferences } from "./phase-validation"
import type { Failure } from "./pr-contracts"
import type { PhaseValidation } from "./runtime/contracts"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { feedbackProcessingSchema, emptyFeedback } from "./feedback"

export const recheckDecisionSchema = z.strictObject({
  findingId: findingIdSchema,
  trackingRevision: z.number().int().nonnegative().safe(),
  snapshot: snapshotSchema,
  verdict: z.enum(["persists", "addressed", "unknown"]),
  reason: z.string().trim().min(1).max(2_000),
  evidence: z.array(codeReferenceSchema).max(12),
}).refine((result) => result.verdict === "unknown" || result.evidence.length > 0,
  "conclusive rechecks require current-head evidence")
export const recheckOutputSchema = z.strictObject({ results: z.array(recheckDecisionSchema).max(4) })
  .refine(({ results }) => new Set(results.map(({ findingId }) => findingId)).size === results.length, "duplicate recheck IDs")
const followUpFields = {
  due: z.array(findingIdSchema),
  rechecks: z.array(validatedRecheckSchema),
  feedback: feedbackProcessingSchema.default(emptyFeedback),
}
const findings = z.array(findingSchema).default([])
const uniqueFollowUpIds = ({ due, rechecks }: { due: readonly string[]; rechecks: readonly ValidatedRecheck[] }) =>
  new Set(due).size === due.length && new Set(rechecks.map(({ findingId }) => findingId)).size === rechecks.length
export const followUpSchema = z.strictObject({ ...followUpFields, verifiedCandidates: z.array(verifiedIssueSchema).max(8).default([]), findings })
  .refine(uniqueFollowUpIds, "follow-up IDs must be unique")
export const publicationFollowUpSchema = z.strictObject({ ...followUpFields, verifiedCandidates: z.array(publicationIssueSchema).max(8).default([]), findings })
  .refine(uniqueFollowUpIds, "follow-up IDs must be unique")
export const emptyFollowUp = () => ({ due: [], rechecks: [], feedback: emptyFeedback(), verifiedCandidates: [], findings: [] })

export function planDueFindings(findings: readonly Finding[], touchedPaths: readonly string[]): Finding[] {
  const touched = new Set(touchedPaths)
  return findings.filter(({ tracking }) => tracking.state === "open").sort((left, right) =>
    Number(touched.has(right.path) || touched.has(right.externalBinding?.integrationPath ?? "")) - Number(touched.has(left.path) || touched.has(left.externalBinding?.integrationPath ?? "")) ||
    Number(left.code.kind === "addressed") - Number(right.code.kind === "addressed") ||
    (left.lastRecheckedAt === null ? right.lastRecheckedAt === null ? 0 : -1 : right.lastRecheckedAt === null ? 1 : compareInstants(left.lastRecheckedAt, right.lastRecheckedAt)) ||
    Number(left.id.slice(left.id.lastIndexOf("-") + 1)) - Number(right.id.slice(right.id.lastIndexOf("-") + 1)))
}

export function canContinueRecheckBatches(code: Failure["code"]): boolean {
  return ["verification-timeout", "read-budget", "request-budget", "step-budget-exhausted"].includes(code)
}

export function batchesOfFour<T>(values: readonly T[]): T[][] {
  const batches: T[][] = []
  for (let index = 0; index < values.length; index += 4) batches.push(values.slice(index, index + 4))
  return batches
}

export function missingRecheck(finding: Finding, snapshot: Snapshot, reason: string): ValidatedRecheck {
  return { findingId: finding.id, trackingRevision: finding.trackingRevision, snapshot,
    code: { kind: "unknown", attemptedSnapshot: snapshot, reason, notRun: true,
      lastConclusive: finding.code.kind === "unknown" ? finding.code.lastConclusive : finding.code.evidence } }
}

export function provesIndependentLocalRemoval(finding: Finding, reference: z.infer<typeof codeReferenceSchema>, text: string): boolean {
  if (finding.externalBinding === undefined || reference.side !== "head" || reference.path !== finding.externalBinding.integrationPath) return false
  const lines = splitLines(text)
  const comment = reference.path.endsWith(".py") ? /^[ \t]*(?:#[^\\\r]*)?$/u :
    /\.(?:java|[cm]?[jt]sx?)$/u.test(reference.path) ? /^[ \t]*(?:\/\/[^\\\r\u2028\u2029]*)?$/u : null
  return comment !== null && reference.startLine === 1 && reference.endLine === lines.length &&
    reference.excerpt === lines.join("\n") && lines.every((line) => comment.test(line))
}

export async function validateRecheckValue(raw: unknown, due: readonly Finding[], snapshot: Snapshot,
  validation: PhaseValidation, materialDirectory: string): Promise<ValidatedRecheck[]> {
  const output = recheckOutputSchema.parse(raw)
  const results: ValidatedRecheck[] = []
  for (const result of output.results) {
    const finding = due.find(({ id }) => id === result.findingId)
    if (!finding || finding.trackingRevision !== result.trackingRevision || canonicalJson(snapshot) !== canonicalJson(result.snapshot)) {
      throw new Error("recheck " + result.findingId + " must name a requested ID, its exact tracking revision, and the frozen snapshot")
    }
    const headSources = new Map<string, string>()
    await validateReferences(result.evidence, async (reference) => {
      if (reference.side !== "head") throw new CitationError("wrong-side", snapshot.mergeBaseSha, reference)
      if (!validation.includedFiles.some((file) => file.side === "head" && file.path === reference.path)) throw new CitationError("absent-source", snapshot.headSha, reference)
      const text = headSources.get(reference.path) ?? await readFile(resolve(materialDirectory, "head", reference.path), "utf8")
      headSources.set(reference.path, text)
      return text
    }, snapshot, index => ({ candidateId: result.findingId, field: "evidence[" + index + "]" }))
    const bindingChanged = !isCurrentExternalBinding(finding, validation.serviceContext?.bundleDigest ?? null)
    const proof = bindingChanged && result.verdict === "addressed" ? result.evidence.find((reference) =>
      provesIndependentLocalRemoval(finding, reference, headSources.get(reference.path)!)) : undefined
    if (bindingChanged && result.verdict !== "unknown" && proof === undefined) throw new Error("changed service binding requires unknown unless current local evidence independently proves removal")
    if (result.verdict === "unknown") results.push({ ...missingRecheck(finding, snapshot, result.reason),
      code: { kind: "unknown", attemptedSnapshot: snapshot, reason: result.reason, notRun: false,
        lastConclusive: finding.code.kind === "unknown" ? finding.code.lastConclusive : finding.code.evidence } })
    else results.push({ findingId: finding.id, trackingRevision: result.trackingRevision, snapshot,
      ...(proof ? { independentLocalProof: "local-code-removed" as const } : {}),
      code: { kind: result.verdict, evidence: { snapshot, reference: proof ?? result.evidence[0]!, summary: result.reason } } })
  }
  return results
}

export function completeRechecks(due: readonly Finding[], results: readonly ValidatedRecheck[], snapshot: Snapshot): ValidatedRecheck[] {
  if (new Set(results.map(({ findingId }) => findingId)).size !== results.length || results.some(({ findingId }) => !due.some(({ id }) => id === findingId))) {
    throw new Error("rechecks contain a duplicate or unrequested finding")
  }
  if (results.some((result) => canonicalJson(result.snapshot) !== canonicalJson(snapshot))) throw new Error("recheck snapshot differs from the frozen snapshot")
  return due.map((finding) => results.find(({ findingId }) => findingId === finding.id) ??
    missingRecheck(finding, snapshot, "The recheck batch did not return a validated result before its deadline."))
}
