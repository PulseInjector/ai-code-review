import { hashText } from "./canonical-json"
import { decodeServiceText, serviceSourcePath, type ServiceContext } from "./service-context"
import { readFile } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { codeReferenceSchema, coversExternalReferences, externalExcerpt, externalExcerptDigest, normalizeDiscoveryCandidates, sortExternalReferences, parseDiscoveryOutput, parseVerificationOutput, splitLines, type Candidate, type ExternalReference, type PublicationExternalReference, type CodeReference, type Verification } from "./contracts"
import type { PrOutcome, PublicationPrOutcome } from "./pr-contracts"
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

export function publicationReferences(result: Extract<PrOutcome | PublicationPrOutcome, { kind: "reviewed" }>["result"]): CodeReference[] {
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

type CitationLocation = Pick<CodeReference, "side" | "path" | "startLine" | "endLine"> |
  (Pick<ExternalReference, "startLine" | "endLine"> & { side: "external"; path: string })
type CitationField = { candidateId: string; field: string }

export class CitationError extends Error {
  readonly path: string
  constructor(readonly code: "absent-source" | "wrong-side" | "out-of-range" | "excerpt-mismatch" | "outside-diff" | "external-source-digest" | "missing-external-evidence",
    readonly sourceSha: string, location: CitationLocation | string, field?: CitationField, hint?: string) {
    const path = typeof location === "string" ? location : location.path
    const range = typeof location === "string" ? "" : " " + location.side + " " + location.startLine + ".." + location.endLine
    const subject = field ? " candidateId=" + JSON.stringify(field.candidateId) + " field=" + field.field : ""
    const description = code === "excerpt-mismatch" ? " (citation excerpt does not match)" : code === "out-of-range" ? " (citation line range is outside source)" : ""
    super("citation " + code + description + ":" + subject + range + " path=" + JSON.stringify(path) + " source=" + sourceSha + (hint ? ". " + hint : ""))
    this.path = path
  }
}

export function validateChangeAnchor(reference: CodeReference, validation: Pick<PhaseValidation, "snapshot" | "deletedAnchors" | "changedHeadPaths">, field?: CitationField): void {
  const sha = reference.side === "head" ? validation.snapshot.headSha : validation.snapshot.mergeBaseSha
  if (reference.side === "head") {
    if (!validation.changedHeadPaths.includes(reference.path)) throw new CitationError("outside-diff", sha, reference, field)
  } else {
    const anchor = validation.deletedAnchors.find(({ path, sourceSha }) => path === reference.path && sourceSha === sha)
    if (!anchor || !anchor.intervals.some(({ startLine, endLine }) => reference.startLine <= endLine && reference.endLine >= startLine)) throw new CitationError("outside-diff", sha, reference, field)
  }
}

function uniqueExcerptHint(lines: readonly string[], excerpt: string): string | undefined {
  const wanted = excerpt.trim().split("\n")
  if (!wanted[0] || lines.length > 100_000 || wanted.length > 12) return undefined
  let match: number | undefined
  for (let index = 0; index + wanted.length <= lines.length; index++) {
    if ((wanted.length === 1 ? lines[index]!.trim() : lines[index]!.trimStart()) !== wanted[0]) continue
    if (lines.slice(index, index + wanted.length).join("\n").trim() !== excerpt.trim()) continue
    if (match !== undefined) return undefined
    match = index + 1
  }
  if (match !== undefined) return "The trimmed excerpt uniquely matches lines " + match + ".." + (match + wanted.length - 1) + " in this source. Check the citation range."
}

export async function validateReferences(references: readonly CodeReference[], readSource: (reference: CodeReference) => Promise<string>,
  snapshot?: PhaseValidation["snapshot"], fieldAt?: (index: number) => CitationField): Promise<void> {
  for (const [index, reference] of references.entries()) {
    const sha = (reference.side === "head" ? snapshot?.headSha : snapshot?.mergeBaseSha) ?? "unavailable"
    const field = fieldAt?.(index)
    let source: string
    try { source = await readSource(reference) }
    catch (error) {
      if (error instanceof CitationError && field) throw new CitationError(error.code, sha, reference, field)
      throw error
    }
    const lines = splitLines(source)
    if (reference.endLine > lines.length) throw new CitationError("out-of-range", sha, reference, field)
    if (lines.slice(reference.startLine - 1, reference.endLine).join("\n").trim() !== reference.excerpt.trim()) {
      throw new CitationError("excerpt-mismatch", sha, reference, field, uniqueExcerptHint(lines, reference.excerpt))
    }
  }
}

function materialReader(validation: PhaseValidation, materialDirectory: string): (reference: CodeReference) => Promise<string> {
  return async (reference) => {
    if (!validation.includedFiles.some((file) => file.side === reference.side && file.path === reference.path)) {
      throw new CitationError(validation.includedFiles.some((file) => file.path === reference.path) ? "wrong-side" : "absent-source", reference.side === "head" ? validation.snapshot.headSha : validation.snapshot.mergeBaseSha, reference)
    }
    const root = resolve(materialDirectory)
    const path = resolve(root, reference.side, reference.path)
    if (!within(root, path)) throw new Error("citation path escapes the prepared snapshot: " + reference.path)
    return readFile(path, "utf8")
  }
}

async function validateExternalReferences(references: readonly ExternalReference[], validation: PhaseValidation, materialDirectory: string,
  candidateId: string, name: string): Promise<void> {
  const sources = new Map<string, string>()
  for (const [index, reference] of references.entries()) {
    const source = validation.serviceContext?.sources.find(({ sourceId }) => sourceId === reference.sourceId)
    const location = { ...reference, side: "external" as const, path: serviceSourcePath(reference.sourceId) }
    const field = { candidateId, field: name + "[" + index + "]" }
    if (!source) throw new CitationError("absent-source", reference.sourceDigest, location, field)
    if (source.sha256 !== reference.sourceDigest) throw new CitationError("external-source-digest", reference.sourceDigest, location, field)
    let text = sources.get(source.sourceId)
    if (text === undefined) {
      const bytes = await readFile(resolve(materialDirectory, serviceSourcePath(source.sourceId)))
      if (hashText(bytes) !== source.sha256) throw new CitationError("external-source-digest", reference.sourceDigest, location, field)
      text = decodeServiceText(bytes)
      sources.set(source.sourceId, text)
    }
    const lines = splitLines(text)
    if (reference.endLine > lines.length) throw new CitationError("out-of-range", reference.sourceDigest, location, field)
    const excerpt = externalExcerpt(reference, text)
    if (excerpt.length > 500 || excerpt.trim().length === 0 || excerpt.trim() !== reference.excerpt.trim()) {
      throw new CitationError("excerpt-mismatch", reference.sourceDigest, location, field, uniqueExcerptHint(lines, reference.excerpt))
    }
  }
}

export function verifyPublicationExternalReference(reference: PublicationExternalReference, sources: ReadonlyMap<string, ServiceContext["sources"][number]>): void {
  const source = sources.get(reference.sourceId)
  if (!source) throw new CitationError("absent-source", reference.sourceDigest, reference.sourceId)
  if (source.sha256 !== reference.sourceDigest) throw new CitationError("external-source-digest", reference.sourceDigest, reference.sourceId)
  if (reference.endLine > splitLines(source.text).length) throw new CitationError("out-of-range", reference.sourceDigest, reference.sourceId)
  const excerpt = externalExcerpt(reference, source.text)
  if (excerpt.length > 500 || excerpt.trim().length === 0) throw new CitationError("excerpt-mismatch", reference.sourceDigest, reference.sourceId)
  if (externalExcerptDigest(excerpt) !== reference.excerptDigest) {
    throw new CitationError("excerpt-mismatch", reference.sourceDigest, reference.sourceId)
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
    validateChangeAnchor(candidate.changeLocation, validation, { candidateId: candidate.id, field: "changeLocation" })
    await validateReferences([candidate.changeLocation, ...candidate.citations], materialReader(validation, materialDirectory), validation.snapshot,
      index => ({ candidateId: candidate.id, field: index === 0 ? "changeLocation" : "citations[" + (index - 1) + "]" }))
    await validateExternalReferences(candidate.externalCitations ?? [], validation, materialDirectory, candidate.id, "externalCitations")
  }
  return normalizeDiscoveryCandidates(candidates)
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
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
  for (const verification of verifications) {
    const { candidateId } = verification
    await validateReferences(verification.evidence, materialReader(validation, materialDirectory), validation.snapshot,
      index => ({ candidateId, field: "evidence[" + index + "]" }))
    await validateExternalReferences(verification.externalEvidence ?? [], validation, materialDirectory, candidateId, "externalEvidence")
    const citations = byId.get(verification.candidateId)?.externalCitations ?? []
    if (verification.decision === "keep") {
      const missing = citations.findIndex(citation => !coversExternalReferences([citation], verification.externalEvidence ?? []))
      if (missing >= 0) {
        const citation = citations[missing]!
        throw new CitationError("missing-external-evidence", citation.sourceDigest, { ...citation, side: "external", path: serviceSourcePath(citation.sourceId) },
          { candidateId, field: "externalEvidence for externalCitations[" + missing + "]" })
      }
    }
    if (verification.decision !== "keep" || !validation.retainedFindingIds?.length) continue
    if (verification.match === undefined) throw new Error("candidate " + candidateId + " requires a root-cause match decision against retained findings")
    if (validation.matchInputComplete === false && verification.match.kind !== "unknown") throw new Error("candidate " + candidateId + " has incomplete matching material and requires an unknown match")
    if (verification.match.kind === "existing" && !validation.retainedFindingIds.includes(verification.match.findingId)) throw new Error("candidate " + candidateId + " match names a foreign finding")
  }
  return verifications.map(({ externalEvidence, ...verification }) => ({
    ...verification, ...(externalEvidence?.length ? { externalEvidence: sortExternalReferences(externalEvidence) } : {}),
  }))
}
