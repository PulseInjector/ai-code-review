import { z } from "zod"
import { codeReferenceSchema, snapshotSchema, verifiedIssueSchema, type Snapshot } from "./contracts"
import { findingIdSchema, findingSchema, validatedRecheckSchema, type Finding, type ValidatedRecheck } from "./finding"
import { canonicalJson, compareInstants } from "./canonical-json"
import { validateReferences } from "./phase-validation"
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
export const followUpSchema = z.strictObject({
  due: z.array(findingIdSchema),
  rechecks: z.array(validatedRecheckSchema),
  feedback: feedbackProcessingSchema.default(emptyFeedback),
  verifiedCandidates: z.array(verifiedIssueSchema).max(8).default([]),
  findings: z.array(findingSchema).default([]),
}).refine(({ due, rechecks }) => new Set(due).size === due.length && new Set(rechecks.map(({ findingId }) => findingId)).size === rechecks.length,
  "follow-up IDs must be unique")
export const emptyFollowUp = () => ({ due: [], rechecks: [], feedback: emptyFeedback(), verifiedCandidates: [], findings: [] })

export function planDueFindings(findings: readonly Finding[], touchedPaths: readonly string[]): Finding[] {
  const touched = new Set(touchedPaths)
  return findings.filter(({ tracking }) => tracking.state === "open").sort((left, right) =>
    Number(touched.has(right.path)) - Number(touched.has(left.path)) ||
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

export async function validateRecheckValue(raw: unknown, due: readonly Finding[], snapshot: Snapshot,
  validation: PhaseValidation, materialDirectory: string): Promise<ValidatedRecheck[]> {
  const output = recheckOutputSchema.parse(raw)
  const results: ValidatedRecheck[] = []
  for (const result of output.results) {
    const finding = due.find(({ id }) => id === result.findingId)
    if (!finding || finding.trackingRevision !== result.trackingRevision || canonicalJson(snapshot) !== canonicalJson(result.snapshot)) {
      throw new Error("recheck must name a requested ID, its exact tracking revision, and the frozen snapshot")
    }
    if (result.evidence.some((reference) => reference.side !== "head")) throw new Error("recheck evidence must use current head")
    await validateReferences(result.evidence, async (reference) => {
      if (!validation.includedFiles.some((file) => file.side === "head" && file.path === reference.path)) throw new Error("recheck citation is not in the prepared head snapshot")
      return readFile(resolve(materialDirectory, "head", reference.path), "utf8")
    })
    if (result.verdict === "unknown") results.push({ ...missingRecheck(finding, snapshot, result.reason),
      code: { kind: "unknown", attemptedSnapshot: snapshot, reason: result.reason, notRun: false,
        lastConclusive: finding.code.kind === "unknown" ? finding.code.lastConclusive : finding.code.evidence } })
    else results.push({ findingId: finding.id, trackingRevision: result.trackingRevision, snapshot,
      code: { kind: result.verdict, evidence: { snapshot, reference: result.evidence[0]!, summary: result.reason } } })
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
