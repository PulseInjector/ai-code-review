import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { candidateDigest, toPublicationIssue } from "./contracts"
import { serviceContextFixture } from "./fixtures/service-context"
import { serviceContextCatalog, serviceSourcePath } from "./service-context"
import { citedSourceFileBytes, checkCitationSourceBytes, uniqueCitationSources, validateDiscoveryValue, validateVerificationValue } from "./phase-validation"

test("publication counts source bytes once per commit and path at exact boundaries", () => {
  const snapshot = { headSha: "a".repeat(40), mergeBaseSha: "b".repeat(40) }
  const head = { side: "head", path: "src/code.ts", bytes: citedSourceFileBytes } as const
  const base = { ...head, side: "merge-base" } as const
  expect(uniqueCitationSources([head, base, head], snapshot)).toEqual([head, base])
  expect(uniqueCitationSources([head, base], { ...snapshot, mergeBaseSha: snapshot.headSha })).toHaveLength(1)
  expect(() => checkCitationSourceBytes([head, base, head], snapshot)).not.toThrow()
  expect(() => checkCitationSourceBytes([head, { ...base, bytes: citedSourceFileBytes + 1 }], snapshot)).toThrow(/per-file/)
  expect(() => checkCitationSourceBytes([head, base, { ...head, path: "src/extra.ts", bytes: 1 }], snapshot)).toThrow(/aggregate/)
})

test("external references require exact pinned lines, a local anchor, and evidence for every cited source", async () => {
  const root = await mkdtemp(join(tmpdir(), "service-citations-"))
  try {
    const services = serviceContextFixture({ orders: "  exact order contract\r\nnext line\n", stock: "Stock returns availability.\n" })
    await mkdir(join(root, "head"))
    await mkdir(join(root, "contracts"))
    await writeFile(join(root, "head/Code.java"), "class Code {}\n")
    for (const source of services.sources) await writeFile(join(root, serviceSourcePath(source.sourceId)), source.text)
    const local = { side: "head" as const, path: "Code.java", startLine: 1, endLine: 1, excerpt: "class Code {}" }
    const validation = {
      snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) },
      changedHeadPaths: [local.path], deletedAnchors: [], includedFiles: [local], serviceContext: serviceContextCatalog(services),
    }
    const [orders, stock] = services.sources.map(({ sourceId, sha256, text }) => ({
      sourceId, sourceDigest: sha256, startLine: 1, endLine: 1, excerpt: text.split(/\r?\n/u)[0]!,
    }))
    const candidate = { id: "C-1", changeLocation: local, trigger: "Request", consequence: "Wrong response", rootCause: "Local contract mismatch",
      citations: [local], externalCitations: [stock!, orders!] }
    const discover = (input: unknown) => validateDiscoveryValue({ candidates: [input] }, validation, root)
    const candidates = await discover(candidate)
    for (const reference of [
      { ...orders!, sourceId: "missing" }, { ...orders!, sourceDigest: "f".repeat(64) },
      { ...orders!, endLine: 3 }, { ...orders!, excerpt: orders!.excerpt.trim() },
    ]) await expect(discover({ ...candidate, externalCitations: [reference] })).rejects.toThrow()
    await expect(discover({ ...candidate, citations: [] })).rejects.toThrow()
    await expect(discover({ ...candidate, changeLocation: { ...local, path: serviceSourcePath("orders") } })).rejects.toThrow("outside-diff")
    const verification = { candidateId: candidate.id, decision: "keep" as const, reason: "Both service contracts apply",
      evidence: [local], externalEvidence: [stock!, orders!] }
    const verify = (input: unknown) => validateVerificationValue({ verifications: [input] }, candidates, validation, root)
    for (const source of [orders!, stock!]) {
      await expect(verify({ ...verification, externalEvidence: [source] })).rejects.toThrow("missing-external-evidence")
    }
    for (const decision of ["keep", "reject"]) await expect(verify({ ...verification, decision, evidence: [] })).rejects.toThrow()
    const [accepted] = await verify(verification)
    if (accepted?.decision !== "keep") throw new Error("expected a keep")
    const publication = toPublicationIssue({ candidate: candidates[0]!, verification: accepted })
    expect(JSON.stringify(publication)).not.toContain(orders!.excerpt.trim())
    expect(candidateDigest(candidate)).toBe(candidateDigest(publication.candidate))
    expect(candidateDigest({ ...candidate, externalCitations: [orders!, stock!] })).toBe(candidateDigest(candidate))

    await writeFile(join(root, serviceSourcePath("orders")), "Changed contract.\n")
    await expect(verify(verification)).rejects.toThrow("external-source-digest")
  } finally { await rm(root, { recursive: true, force: true }) }
})
