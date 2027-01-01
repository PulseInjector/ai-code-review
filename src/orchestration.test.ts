import { expect, test } from "bun:test"
import { SPECIALISTS, mergeDiscovery, planDiscovery, plannedDiscoverySchema, type DiscoveryPolicy, type SpecialistObservation } from "./orchestration"
import type { ContextManifest } from "./context"
import type { Candidate } from "./contracts"
const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
const context = (paths = ["A.java"], lines = 10, status: ContextManifest["status"] = "complete"): ContextManifest => ({
  snapshot, scope: null, fingerprintInput: null, status,
  limits: { maxChangedFiles: 50, maxPatchBytes: 262144, maxSnapshotBytes: 8388608 }, files: [],
  changes: paths.map((newPath) => ({ status: "M", oldOid: null, newOid: null, patchDigest: null, deletedLines: [], addedLines: [], fullDeletedPath: null, fullDeletedLines: [], admission: [], sourceSha: snapshot.baseSha, newPath, included: true, patchStats: { bytes: 100, changedLines: lines } })),
  serviceContextDigest: null, policyDiagnostics: [], coverage: { includedPaths: paths, excludedPaths: [], incompletePaths: [] },
})
const tiered: DiscoveryPolicy = { kind: "tiered-specialists", classifierVersion: "scope-v1" }
const forced: DiscoveryPolicy = { kind: "forced-specialists" }

test("deterministic tiering keeps every concern on small diffs and never skips docs", () => {
  expect(planDiscovery({ context: context(["README.md"]), policy: tiered })).toMatchObject({ kind: "monolithic", tier: "trivial", maxSteps: 8 })
  expect(planDiscovery({ context: context(["A.java", "B.java"], 30), policy: tiered })).toMatchObject({ kind: "monolithic", tier: "lite", maxSteps: 16 })
  for (const input of [context(["A.java"], 61), context(["A.java", "B.java", "C.java"]), context(["A.java"], 1, "partial")]) {
    expect(planDiscovery({ context: input, policy: tiered })).toMatchObject({ kind: "specialists", tier: "full", roles: SPECIALISTS.map(({ id }) => id) })
  }
  for (const status of ["R100", "D"]) {
    const input = context(["A.java"]); input.changes[0]!.status = status
    expect(planDiscovery({ context: input, policy: tiered })).toMatchObject({ tier: "full" })
  }
  const missingStats = context(); delete missingStats.changes[0]!.patchStats
  expect(planDiscovery({ context: missingStats, policy: tiered })).toMatchObject({ tier: "full" })
  expect(planDiscovery({ context: context(), policy: forced })).toMatchObject({ kind: "specialists", tier: "lite" })
  expect(planDiscovery({ context: context([]), policy: forced })).toEqual({ kind: "none", reason: "no-changes" })
  const omitted = context(); omitted.changes[0]!.included = false
  expect(planDiscovery({ context: omitted, policy: forced })).toEqual({ kind: "none", reason: "all-omitted" })
})
const candidate = (rootCause: string, index = 1): Candidate => ({ id: `local-${index}`, trigger: "trigger", consequence: "effect", rootCause,
  changeLocation: { side: "head", path: "A.java", startLine: index, endLine: index, excerpt: "line" },
  citations: [{ side: "head", path: "A.java", startLine: index, endLine: index, excerpt: "line" }],
})
test("merge is completion-order independent, round-robin, provenance-preserving and capped at eight", () => {
  const planned = planDiscovery({ context: context(), policy: forced })
  const observations: SpecialistObservation[] = SPECIALISTS.map(({ id }) => ({ kind: "complete", role: id, candidates: [1, 2, 3].map((i) => candidate(id, i)) }))
  const merged = mergeDiscovery({ snapshot, planned, observations })
  expect(merged.candidates.map(({ id }) => id)).toEqual(["B-1", "L-1", "C-1", "B-2", "L-2", "C-2", "B-3", "L-3"])
  expect(merged.dispositions.filter(({ kind }) => kind === "candidate-cap")).toHaveLength(1)
  expect(mergeDiscovery({ snapshot, planned, observations: [...observations].reverse() })).toEqual(merged)
  for (const item of merged.dispositions) if (item.kind === "admitted") expect(item.origins[0]?.contentDigest).toMatch(/^[a-f0-9]{64}$/u)
})
test("exact duplicates keep all origins and incomplete roles stay explicit", () => {
  const planned = planDiscovery({ context: context(), policy: forced })
  const observations: SpecialistObservation[] = [
    { kind: "complete", role: "boundary", candidates: [candidate("same cause")] },
    { kind: "complete", role: "logic", candidates: [candidate(" SAME   cause ")] },
    { kind: "incomplete", role: "contract", cause: "timeout", message: "deadline" },
  ]
  const result = mergeDiscovery({ snapshot, planned, observations })
  expect(result.candidates.map(({ id }) => id)).toEqual(["B-1"])
  expect(result.dispositions[0]).toMatchObject({ kind: "admitted", origins: [{ role: "boundary" }, { role: "logic" }] })
  expect(result.dispositions[1]).toMatchObject({ kind: "exact-duplicate", retainedId: "B-1" })
  expect(result.incompleteRoles).toHaveLength(1)
  expect(() => mergeDiscovery({ snapshot, planned, observations: observations.slice(0, 2) })).toThrow("exactly one")
  expect(plannedDiscoverySchema.safeParse({ ...planned, roles: ["logic", "boundary", "contract"] }).success).toBe(false)
})
