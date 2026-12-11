import { canonicalizeCandidates, selectDisplayCandidates } from "./contracts"
import { knownUsage } from "./fixtures/usage"
import { expect, test } from "bun:test"
import { deriveKeepPublication, parseCandidate, parseDiscoveryOutput, parseReviewResult, parseSnapshot, parseVerification, parseVerificationOutput } from "./contracts"

const sha = "a".repeat(40)
const reference = { side: "head", path: "src/example/OrderService.java", startLine: 9, endLine: 9, excerpt: "return null;" }
const candidate = {
  id: "C-1",
  changeLocation: reference,
  trigger: "No orders exist for the customer",
  consequence: "The caller throws instead of returning zero",
  rootCause: "A nullable result is iterated without a guard",
  citations: [reference],
}
const verification = { candidateId: "C-1", decision: "keep", reason: "The caller has no guard", evidence: [reference] }

test("parses the minimal review contracts", () => {
  const snapshot = parseSnapshot({ baseSha: sha, headSha: sha, mergeBaseSha: sha })
  expect(parseCandidate(candidate).id).toBe("C-1")
  expect(parseVerification(verification).decision).toBe("keep")
  expect(parseReviewResult({
    runId: "run-1", scope: null,
    snapshot,
    status: "complete",
    issues: [{ candidate, verification }],
    coverage: { includedPaths: [reference.path], excludedPaths: [], incompletePaths: [], unverifiedCandidateIds: [], notes: [] },
    stageErrors: [],
    usage: knownUsage(10, 20),
    versions: { program: "0.1", sdk: "2.2.7", config: "v1", discoverPrompt: "v1", verifyPrompt: "v1" },
    durationMs: 25,
  }).issues).toHaveLength(1)
})

test("rejects unresolved SHAs, unsafe paths, invalid ranges, and missing claims", () => {
  expect(() => parseSnapshot({ baseSha: "main", headSha: sha, mergeBaseSha: sha })).toThrow()
  expect(() => parseCandidate({ ...candidate, citations: [{ ...reference, path: "../secret" }] })).toThrow()
  expect(() => parseCandidate({ ...candidate, changeLocation: { ...reference, startLine: 10, endLine: 9 } })).toThrow()
  expect(() => parseCandidate({ ...candidate, trigger: " " })).toThrow()
  expect(parseCandidate({ ...candidate, changeLocation: { ...reference, side: "merge-base" } }).changeLocation.side).toBe("merge-base")
})

test("requires evidence for a conclusive verification", () => {
  expect(() => parseVerification({ ...verification, evidence: [] })).toThrow()
  expect(parseVerification({ candidateId: "C-1", decision: "unknown", reason: "Caller is unavailable", evidence: [] }).decision).toBe("unknown")
})

test("discovery output has unique candidate IDs and a fixed limit", () => {
  expect(parseDiscoveryOutput({ candidates: [candidate] }).candidates).toHaveLength(1)
  expect(() => parseDiscoveryOutput({ candidates: [candidate, candidate] })).toThrow()
  expect(() => parseDiscoveryOutput({ candidates: Array.from({ length: 9 }, (_, i) => ({ ...candidate, id: `C-${i}` })) })).toThrow()
})

test("verification output has unique candidate IDs and a fixed limit", () => {
  expect(parseVerificationOutput({ verifications: [verification] }).verifications).toHaveLength(1)
  expect(() => parseVerificationOutput({ verifications: [verification, verification] })).toThrow()
  expect(() => parseVerificationOutput({
    verifications: Array.from({ length: 9 }, (_, i) => ({ ...verification, candidateId: `C-${i}` })),
  })).toThrow()
})

test("rejects published issues without a matching keep decision", () => {
  const result = {
    runId: "run-1", scope: null,
    snapshot: { baseSha: sha, headSha: sha, mergeBaseSha: sha },
    status: "complete",
    issues: [{ candidate, verification: { ...verification, candidateId: "C-2" } }],
    coverage: { includedPaths: [], excludedPaths: [], incompletePaths: [], unverifiedCandidateIds: [], notes: [] },
    stageErrors: [],
    usage: { kind: "unknown", reason: "session interrupted" },
    versions: { program: "0.1", sdk: "2.2.7", config: "v1", discoverPrompt: "v1", verifyPrompt: "v1" },
    durationMs: 0,
  }
  expect(() => parseReviewResult(result)).toThrow()
  expect(() => parseReviewResult({
    ...result,
    issues: [{ candidate, verification }],
    coverage: { ...result.coverage, excludedPaths: [], incompletePaths: [reference.path].map((path) => ({ path, reason: "snapshot-limit" as const })) },
  })).toThrow()
  expect(() => parseReviewResult({ ...result, status: "failed", issues: [{ candidate, verification }] })).toThrow()
})

test("keep publication reports exact duplicates separately from unpublished caps", () => {
  const candidates = Array.from({ length: 7 }, (_, index) => parseCandidate({ ...candidate, id: `C-${index + 1}`, rootCause: index === 1 ? `  ${candidate.rootCause.toUpperCase()}  ` : index === 0 ? candidate.rootCause : `distinct cause ${index}` }))
  const verifications = candidates.map(({ id }) => parseVerification({ ...verification, candidateId: id }))
  const selected = deriveKeepPublication(candidates, verifications)
  expect(selected.duplicateCandidateIds).toEqual(["C-2"])
  expect(selected.unpublishedCandidateIds).toEqual(["C-7"])
  expect(selected.published.map(({ candidate }) => candidate.id)).toEqual(["C-1", "C-3", "C-4", "C-5", "C-6"])
})

test("canonical identities retain raw multiplicity without model IDs or arrival order", () => {
  const snapshot = parseSnapshot({ baseSha: sha, headSha: sha, mergeBaseSha: sha })
  const original = [parseCandidate({ ...candidate, id: "model-a" }), parseCandidate({ ...candidate, id: "model-b" })]
  const first = canonicalizeCandidates(original, snapshot), second = canonicalizeCandidates([...original].reverse().map((candidate, index) => ({ ...candidate, id: `other-${index}` })), snapshot)
  expect(first.candidates).toHaveLength(2)
  expect(new Set(first.occurrences.map(({ canonicalId }) => canonicalId)).size).toBe(1)
  expect(new Set(first.occurrences.map(({ occurrenceId }) => occurrenceId)).size).toBe(2)
  expect(first.occurrences.map(({ canonicalId, occurrenceId }) => ({ canonicalId, occurrenceId }))).toEqual(second.occurrences.map(({ canonicalId, occurrenceId }) => ({ canonicalId, occurrenceId })))
  expect(selectDisplayCandidates(first.candidates).duplicateIds).toHaveLength(1)
})

test("exclusion and informational notes permit completion while incomplete and skip contradictions fail", () => {
  const complete = { runId: "run-1", snapshot: { baseSha: sha, headSha: sha, mergeBaseSha: sha }, scope: null, status: "complete", issues: [], skip: null,
    coverage: { includedPaths: [reference.path], excludedPaths: [{ path: "bun.lock", reason: "noise", ruleId: "noise.lockfile", source: "registry", sourceSha: null }], incompletePaths: [], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: ["An informational note."] },
    stageErrors: [], usage: knownUsage(0, 0), versions: { program: "test", sdk: "2.2.7", config: "test", discoverPrompt: "test", verifyPrompt: "test" }, durationMs: 0 }
  expect(parseReviewResult(complete).status).toBe("complete")
  expect(() => parseReviewResult({ ...complete, coverage: { ...complete.coverage, incompletePaths: [{ path: "bun.lock", reason: "unfinished" }] } })).toThrow()
  expect(() => parseReviewResult({ ...complete, status: "skipped" })).toThrow()
  expect(() => parseReviewResult({ ...complete, skip: { reason: "no-changes" } })).toThrow()
})
