import { readFile } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { codeReferenceSchema, parseDiscoveryOutput, parseVerificationOutput, splitLines, type Candidate, type CodeReference, type Verification } from "./contracts"
import type { PrOutcome } from "./pr-contracts"
import type { PhaseValidation } from "./runtime/contracts"

export const citedSourceFileBytes = 8 * 1024 * 1024
export const citedSourceTotalBytes = 16 * 1024 * 1024

type SourceLocation = Pick<CodeReference, "side" | "path">
export function uniqueCitationSources<T extends SourceLocation>(sources: readonly T[], snapshot: Pick<PhaseValidation["snapshot"], "headSha" | "mergeBaseSha">): T[] {
  return [...new Map(sources.map((source) => [
    JSON.stringify([source.side === "head" ? snapshot.headSha : snapshot.mergeBaseSha, source.path]), source,
  ])).values()]
}

export function checkCitationSourceBytes(sources: readonly (SourceLocation & { bytes: number })[], snapshot: Pick<PhaseValidation["snapshot"], "headSha" | "mergeBaseSha">): void {
  let total = 0
  for (const { bytes, path } of uniqueCitationSources(sources, snapshot)) {
    if (bytes > citedSourceFileBytes) throw new Error("citation source exceeds per-file read cap: " + path)
    total += bytes
    if (total > citedSourceTotalBytes) throw new Error("citation sources exceed aggregate read cap")
  }
}

export function publicationReferences(result: Extract<PrOutcome, { kind: "reviewed" }>["result"]): CodeReference[] {
  return [
    ...[...result.issues, ...result.followUp.verifiedCandidates].flatMap(({ candidate, verification }) =>
      [candidate.changeLocation, ...candidate.citations, ...verification.evidence]),
    ...result.followUp.rechecks.flatMap(({ code }) => code.kind === "unknown" ? [] : [codeReferenceSchema.parse(code.evidence.reference)]),
  ]
}

function within(root: string, target: string): boolean {
  const path = relative(root, target)
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
}

export class CitationError extends Error {
  constructor(readonly code: "absent-source" | "wrong-side" | "out-of-range" | "excerpt-mismatch" | "outside-diff", readonly sourceSha: string, readonly path: string) {
    super(`citation ${code === "excerpt-mismatch" ? "excerpt-mismatch (citation excerpt does not match)" : code === "out-of-range" ? "out-of-range (citation line range is outside source)" : code}: ${sourceSha} ${JSON.stringify(path)}`)
  }
}

export function validateChangeAnchor(reference: CodeReference, validation: Pick<PhaseValidation, "snapshot" | "deletedAnchors" | "changedHeadPaths">): void {
  const sha = reference.side === "head" ? validation.snapshot.headSha : validation.snapshot.mergeBaseSha
  if (reference.side === "head") {
    if (!validation.changedHeadPaths.includes(reference.path)) throw new CitationError("outside-diff", sha, reference.path)
  } else {
    const anchor = validation.deletedAnchors.find(({ path, sourceSha }) => path === reference.path && sourceSha === sha)
    if (!anchor || !anchor.intervals.some(({ startLine, endLine }) => reference.startLine <= endLine && reference.endLine >= startLine)) throw new CitationError("outside-diff", sha, reference.path)
  }
}

export async function validateReferences(references: readonly CodeReference[], readSource: (reference: CodeReference) => Promise<string>, snapshot?: PhaseValidation["snapshot"]): Promise<void> {
  for (const reference of references) {
    const sha = (reference.side === "head" ? snapshot?.headSha : snapshot?.mergeBaseSha) ?? "unavailable"
    const lines = splitLines(await readSource(reference))
    if (reference.endLine > lines.length) throw new CitationError("out-of-range", sha, reference.path)
    if (lines.slice(reference.startLine - 1, reference.endLine).join("\n").trim() !== reference.excerpt.trim()) {
      throw new CitationError("excerpt-mismatch", sha, reference.path)
    }
  }
}

function materialReader(validation: PhaseValidation, materialDirectory: string): (reference: CodeReference) => Promise<string> {
  return async (reference) => {
    if (!validation.includedFiles.some((file) => file.side === reference.side && file.path === reference.path)) {
      throw new CitationError(validation.includedFiles.some((file) => file.path === reference.path) ? "wrong-side" : "absent-source", reference.side === "head" ? validation.snapshot.headSha : validation.snapshot.mergeBaseSha, reference.path)
    }
    const root = resolve(materialDirectory)
    const path = resolve(root, reference.side, reference.path)
    if (!within(root, path)) throw new Error(`citation path escapes the prepared snapshot: ${reference.path}`)
    return readFile(path, "utf8")
  }
}

export async function validateDiscoveryText(text: string, validation: PhaseValidation, materialDirectory: string): Promise<Candidate[]> {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { throw new Error("discovery output is not valid JSON") }
  return validateDiscoveryValue(raw, validation, materialDirectory)
}

export async function validateDiscoveryValue(raw: unknown, validation: PhaseValidation, materialDirectory: string): Promise<Candidate[]> {
  const candidates = parseDiscoveryOutput(raw).candidates
  for (const candidate of candidates) {
    validateChangeAnchor(candidate.changeLocation, validation)
    await validateReferences([candidate.changeLocation, ...candidate.citations], materialReader(validation, materialDirectory), validation.snapshot)
  }
  return candidates
}

export async function validateVerificationText(text: string, candidates: Candidate[], validation: PhaseValidation, materialDirectory: string): Promise<Verification[]> {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { throw new Error("verification output is not valid JSON") }
  return validateVerificationValue(raw, candidates, validation, materialDirectory)
}

export async function validateVerificationValue(raw: unknown, candidates: Candidate[], validation: PhaseValidation, materialDirectory: string): Promise<Verification[]> {
  const verifications = parseVerificationOutput(raw).verifications
  const expected = new Set(candidates.map(({ id }) => id))
  const actual = new Set(verifications.map(({ candidateId }) => candidateId))
  const missing = [...expected].filter((id) => !actual.has(id))
  const unexpected = [...actual].filter((id) => !expected.has(id))
  if (missing.length || unexpected.length) {
    const details = [missing.length ? `missing ${missing.join(", ")}` : "", unexpected.length ? `unexpected ${unexpected.join(", ")}` : ""].filter(Boolean).join("; ")
    throw new Error(`verification candidate IDs do not match discovery output (${details})`)
  }
  await validateReferences(verifications.flatMap((verification) => verification.evidence), materialReader(validation, materialDirectory), validation.snapshot)
  for (const verification of verifications) {
    if (verification.decision !== "keep" || !validation.retainedFindingIds?.length) continue
    if (verification.match === undefined) throw new Error("verified candidate requires a root-cause match decision against retained findings")
    if (validation.matchInputComplete === false && verification.match.kind !== "unknown") throw new Error("incomplete matching material requires an unknown match")
    if (verification.match.kind === "existing" && !validation.retainedFindingIds.includes(verification.match.findingId)) throw new Error("candidate match names a foreign finding")
  }
  return verifications
}
