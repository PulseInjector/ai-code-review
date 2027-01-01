import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { candidateDigest, externalExcerptDigest, externalReferenceSchema, toPublicationIssue } from "./contracts"
import { serviceContextFixture } from "./fixtures/service-context"
import { serviceContextCatalog, serviceSourcePath } from "./service-context"
import { citedSourceFileBytes, checkCitationSourceBytes, uniqueCitationSources, validateDiscoveryValue, validateVerificationValue, verifyPublicationExternalReference } from "./phase-validation"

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
      { ...orders!, endLine: 3 }, { ...orders!, excerpt: "   \t" },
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
    const padded = { ...orders!, excerpt: `\t${orders!.excerpt.trim()}  ` }
    expect(await discover({ ...candidate, externalCitations: [padded] })).toHaveLength(1)
    expect(await verify({ ...verification, externalEvidence: [stock!, padded] })).toHaveLength(1)
    expect(externalExcerptDigest(padded.excerpt)).toBe(externalExcerptDigest(orders!.excerpt))

    await writeFile(join(root, serviceSourcePath("orders")), "Changed contract.\n")
    await expect(verify(verification)).rejects.toThrow("external-source-digest")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("external excerpts enforce the shared empty, 500-byte, and 501-byte boundaries", async () => {
  const source500 = "x".repeat(500) + "\n"
  const source501 = "x".repeat(501) + "\n"
  const sourceIndented502 = "    " + "x".repeat(498) + "\n"
  const bundle = serviceContextFixture({ orders: source500, stock: source501, indented: sourceIndented502, blank: "   \n" })
  const byId = new Map(bundle.sources.map((source) => [source.sourceId, source]))
  const makePublication = (sourceId: string) => {
    const source = byId.get(sourceId)!
    return { sourceId, sourceDigest: source.sha256, startLine: 1, endLine: 1, excerptDigest: externalExcerptDigest(source.text) }
  }
  const makeExternal = (sourceId: string, excerpt: string) => {
    const source = byId.get(sourceId)!
    return { sourceId, sourceDigest: source.sha256, startLine: 1, endLine: 1, excerpt }
  }
  expect(() => externalReferenceSchema.parse(makeExternal("orders", source500.trimEnd()))).not.toThrow()
  expect(() => externalReferenceSchema.parse(makeExternal("orders", "   "))).toThrow()
  expect(() => externalReferenceSchema.parse(makeExternal("stock", source501.trimEnd()))).toThrow()
  const publicationSources = new Map(bundle.sources.map((source) => [source.sourceId, source]))
  expect(() => verifyPublicationExternalReference(makePublication("orders"), publicationSources)).not.toThrow()
  expect(() => verifyPublicationExternalReference({ ...makePublication("orders"), excerptDigest: externalExcerptDigest(`\t${source500.trimEnd()}  `) }, publicationSources)).not.toThrow()
  expect(() => verifyPublicationExternalReference(makePublication("stock"), publicationSources)).toThrow("excerpt-mismatch")
  expect(() => verifyPublicationExternalReference(makePublication("indented"), publicationSources)).toThrow("excerpt-mismatch")
  const root = await mkdtemp(join(tmpdir(), "external-excerpt-boundaries-"))
  try {
    await mkdir(join(root, "head"))
    await mkdir(join(root, "contracts"))
    const local = { side: "head" as const, path: "Code.java", startLine: 1, endLine: 1, excerpt: "class Code {}" }
    await writeFile(join(root, "head/Code.java"), `${local.excerpt}\n`)
    for (const source of bundle.sources) await writeFile(join(root, serviceSourcePath(source.sourceId)), source.text)
    const validation = { snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) },
      changedHeadPaths: [local.path], deletedAnchors: [], includedFiles: [local], serviceContext: serviceContextCatalog(bundle) }
    const candidate = { id: "C-1", changeLocation: local, trigger: "trigger", consequence: "effect", rootCause: "root cause", citations: [local] }
    const referenceFor = (sourceId: string, excerpt: string) => {
      const source = byId.get(sourceId)!
      return { sourceId, sourceDigest: source.sha256, startLine: 1, endLine: 1, excerpt }
    }
    const discover = (reference: ReturnType<typeof referenceFor>) => validateDiscoveryValue({ candidates: [{ ...candidate, externalCitations: [reference] }] }, validation, root)
    expect((await discover(referenceFor("orders", source500.trimEnd())))[0]?.externalCitations).toHaveLength(1)
    await expect(discover(referenceFor("stock", source501.trimEnd()))).rejects.toThrow()
    await expect(discover(referenceFor("indented", sourceIndented502.trim()))).rejects.toThrow("excerpt-mismatch")
    await expect(discover(referenceFor("blank", "   "))).rejects.toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
  const blankSource = byId.get("blank")!
  expect(() => verifyPublicationExternalReference({ sourceId: "blank", sourceDigest: blankSource.sha256, startLine: 1, endLine: 1, excerptDigest: externalExcerptDigest(blankSource.text) }, publicationSources)).toThrow("excerpt-mismatch")
})


test("excerpt mismatches identify candidate and field and suggest only a unique same-file range", async () => {
  const root = await mkdtemp(join(tmpdir(), "citation-range-hint-"))
  try {
    await mkdir(join(root, "head"))
    const path = "Code.java", source = join(root, "head", path)
    await writeFile(source, "before\n  first\n    second\nafter\n")
    const anchor = { side: "head" as const, path, startLine: 1, endLine: 1, excerpt: "before" }
    const validation = { snapshot: { baseSha: "a".repeat(40), mergeBaseSha: "a".repeat(40), headSha: "b".repeat(40) },
      includedFiles: [anchor], changedHeadPaths: [path], deletedAnchors: [] }
    const candidate = { id: "C-1", changeLocation: anchor, trigger: "Request", consequence: "Wrong response", rootCause: "Cause",
      citations: [{ ...anchor, endLine: 2, excerpt: "first\n    second" }] }
    const validate = () => validateDiscoveryValue({ candidates: [candidate] }, validation, root)
    await expect(validate()).rejects.toThrow(/excerpt-mismatch.*candidateId="C-1" field=citations\[0\] head 1\.\.2 path="Code\.java".*uniquely matches lines 2\.\.3/u)
    expect(candidate.citations[0]?.startLine).toBe(1)
    await writeFile(source, "before\n  first\n    second\n  first\n    second\n")
    const error = await validate().catch((error: Error) => error)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).not.toContain("uniquely matches")
  } finally { await rm(root, { recursive: true, force: true }) }
})
