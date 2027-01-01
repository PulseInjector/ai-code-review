import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, realpath, readdir } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hashJson } from "./canonical-json"
import { admitSourceArchive, externalGitEnvironment, externalLimits, externalSnapshotSchema, importExternalSnapshot, reconstructExternalRepository, readExternalSnapshot, sealExternalEvaluation, snippetLocations, externalReplayBundle, externalSnapshotBinding, externalReplayEvents, loadExternalReplayEvents, externalImportSchema, repositoryPairsSchema, externalLimitSchema, resolveAacrRange, resolveSwrSnippet, partitionExternalOccurrences, validateExternalProvenance } from "./eval-external"
import { matchLocators } from "./eval-locator"
import { digestSchema } from "./identity"
import { vector } from "./fixtures/eval"
import { computeMetrics } from "./eval-metrics"
import { observationSchema, frozenBatchSchema, validateBatchFrameSize } from "./eval-contracts"
import { reportEvaluation, runExternalEvaluation, readEvaluation } from "./eval"
import { resolveStoreLocation, openJournal } from "./local-store"
import { runReview } from "./review"
import { emptyReadBudget } from "./runtime/contracts"
import { emptyUsage } from "./usage"
import { DATASET_PINS, SOURCE_RECEIPTS, authenticateDataset, authenticateProjection } from "./eval-external-pins"
import { canonicalJson } from "./canonical-json"

function tar(entries: { path: string; body: string; type?: number }[]) {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    const header = Buffer.alloc(512)
    header.write(entry.path, 0, 100)
    header.write("0000644\0", 100, 8)
    header.write("0000000\0", 108, 8)
    header.write("0000000\0", 116, 8)
    header.write(`${entry.body.length.toString(8).padStart(11, "0")}\0`, 124, 12)
    header.write("00000000000\0", 136, 12)
    header.fill(32, 148, 156)
    header[156] = entry.type ?? 48
    header.write("ustar\0", 257, 6)
    header.write("00", 263, 2)
    const checksum = [...header].reduce((a, b) => a + b, 0)
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8)
    blocks.push(header)
    const data = Buffer.from(entry.body)
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512)
    data.copy(padded)
    if (padded.length) blocks.push(padded)
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

async function makeImport(root: string, source: "swr-bench" | "aacr-bench-v2") {
  const licenseText = `Fixture ${source} license text.`
  const before = tar([{ path: "repo/LICENSE", body: licenseText }, { path: "repo/src/a.py", body: "old\n" }, { path: "repo/.git/config", body: "untrusted" }])
  const after = tar([{ path: "repo/LICENSE", body: licenseText }, { path: "repo/src/a.py", body: "new\n" }, { path: "repo/.git/config", body: "untrusted" }])
  await writeFile(join(root, "before.tar"), before)
  await writeFile(join(root, "after.tar"), after)
  const revision = source === "swr-bench" ? "67ae1d4395ac05f800d62b0e13678eadeb9fa5c7" : "372237f3c35ef61e3eeb90e1fcb0eb465c19bef2"
  const license = source === "swr-bench" ? "MIT" : "Apache-2.0"
  const repo = source === "swr-bench" ? "acme/example" : "acme/example"
  const baseSha = "a".repeat(40), headSha = "b".repeat(40)
  const rows = source === "swr-bench" ? [{
    repo, instance_id: "acme__example-1", pr_title: "LEAKED_TITLE", pr_statement: "LEAKED_STATEMENT", base_commit: baseSha,
    change_introduced: true, pr_commits: [{ sha: headSha, message: "LEAKED_COMMIT_MESSAGE" }],
    changes: [{ change_introducing: { code_snippet: "src/a.py\n@@ -1 +1 @@\n-old\n+new" }, change_discussion: { reviewer: "LEAKED_REVIEWER" } }],
    all_commits: ["LEAKED_COMMIT"]
  }] : [{ pr_url: "https://github.com/acme/example/pull/1", pr_source_commit: baseSha, pr_target_commit: headSha, label: 1, side: "right", path: "src/a.py", from_line: 1, to_line: 1 }]
  const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n")
  await writeFile(join(root, "dataset.jsonl"), bytes)
  const ref = (path: string, content: Uint8Array) => ({ path, sha256: digestSchema.parse(awaitHash(content)), bytes: content.length })
  const pair = {
    repository: repo, baseSha, headSha, topology: "ancestral", originalMergeBase: baseSha, license: { spdxId: license, text: licenseText },
    before: ref("before.tar", before), after: ref("after.tar", after)
  }
  const descriptor = {
    schemaVersion: 2, kind: "local-unverified", source, license: { spdxId: license, text: `Pinned ${license} dataset license text.` },
    dataset: ref("dataset.jsonl", bytes), pairs: [pair], tolerantDistance: 3
  }
  await writeFile(join(root, "descriptor.json"), JSON.stringify(descriptor))
  return { bytes, rows }
}
const awaitHash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

test("locator snippets use fixed added ranges, preserve ambiguity, and skip non-code fields", () => {
  expect(snippetLocations("src/a.py\n@@ -4,1 +8,2 @@ def f():\n-old\n+new")).toEqual([
    { side: "head", path: "src/a.py", startLine: 8, endLine: 9 }
  ])
  expect(snippetLocations("../escape.py\n@@ -1 +1 @@\n-x\n+y")).toEqual([])
})

test("locator assignment maximizes one-to-one cardinality before line distance", () => {
  const roots = [
    { id: "r1", locations: [{ side: "head" as const, path: "src/a.py", startLine: 10, endLine: 10 }] },
    { id: "r2", locations: [{ side: "head" as const, path: "src/a.py", startLine: 11, endLine: 11 }] }
  ]
  const cards = [
    { id: "c1", locations: [{ side: "head" as const, path: "src/a.py", startLine: 10, endLine: 10 }] },
    { id: "c2", locations: [{ side: "head" as const, path: "src/a.py", startLine: 9, endLine: 9 }] }
  ]
  expect(matchLocators({ roots, cards, tolerance: 1 })).toEqual([
    { cardId: "c1", rootId: "r2", distance: 1 },
    { cardId: "c2", rootId: "r1", distance: 1 }
  ])
  expect(matchLocators({ roots, cards: [...cards, { id: "c3", locations: [{ side: "head" as const, path: "src/a.py", startLine: 20, endLine: 20 }] }], tolerance: 1 })).toHaveLength(2)
  expect(matchLocators({ roots, cards, tolerance: 0 })).toEqual([{ cardId: "c1", rootId: "r1", distance: 0 }])
})

test("external adapter seals one-to-one proxy matches and conserves duplicate cards", () => {
  const v = vector(), root = v.batch.cases[0]!.roots[0]!
  const caseSchema = (caseId: string, caseKind: "defect" | "clean", roots: typeof root[]) => ({
    caseId: hashJson(caseId), familyId: "family", leakageGroup: "acme/example", repository: "acme/example", originalBase: "a".repeat(40), originalHead: "b".repeat(40), caseKind, roots: roots.map(r => ({ root: r, locations: [{ side: "head" as const, path: "A.java", startLine: 1, endLine: 1 }], diagnostic: null, mappingMethod: "aacr-range" })), material: null,
    preparation: { kind: "failed" as const, reason: "fixture-source-omitted" }
  })
  const body = {
    externalSnapshotSchema: 2 as const, source: "swr-bench" as const, provenance: { kind: "local-unverified" }, licenseSha256: hashJson("license"), datasetBytes: 100, population: { cases: 2, roots: 1 }, mappingPolicy: "fixed-pr-exact-v2", datasetDigest: hashJson("dataset"), importDigest: hashJson("import"), limits: externalLimits,
    matcherVersion: "hungarian-displayed-first-v2", tolerantDistance: 3,
    cases: [caseSchema("defect", "defect", [{ ...root, locationState: "resolved", paths: ["A.java"] }]), caseSchema("normal", "clean", [])]
  }
  const snapshot = externalSnapshotSchema.parse({ ...body, digest: hashJson(body) })
  const bundle = externalReplayBundle(snapshot, snapshot.cases)
  const caseIds = { defect: hashJson("defect"), normal: hashJson("normal") }
  for (const c of v.batch.cases) { c.caseId = c.caseId === "defect" ? caseIds.defect : caseIds.normal; c.leakageGroup = "acme/example" }
  for (const s of v.batch.schedule) s.caseId = s.caseId === "defect" ? caseIds.defect : caseIds.normal
  v.batch.evidenceClass = "automated-locator-proxy"
  v.batch.adapterVersion = "swr-bench-v2"
  v.batch.matcherVersion = snapshot.matcherVersion
  v.batch.suite = "external-local:swr-bench"
  v.batch.truthDigest = hashJson(externalSnapshotBinding(bundle))
  v.batch.cases[0]!.roots = [{ ...root, locationState: "resolved", paths: ["A.java"] }]
  const observations = v.batch.schedule.map((slot, index) => {
    const original = v.observation(index), candidates = index === 0 ? [original.candidates[0]!, { ...original.candidates[0]!, id: "C-2" }] : original.candidates
    const body = { ...original, candidates, verifications: candidates.map(c => ({ candidateId: c.id, decision: "keep", reason: "Fixture keep", evidence: [c.changeLocation] })), displayedIds: candidates.map(c => c.id), candidateDigest: hashJson(candidates), evidence: { externalSnapshot: externalSnapshotBinding(bundle), "versions.json": { program: v.batch.provenance.programDigest, discoverPrompt: v.batch.provenance.promptDigests.discovery, verifyPrompt: v.batch.provenance.promptDigests.verification } } }
    const { digest: _digest, ...withoutDigest } = body
    return observationSchema.parse({ ...withoutDigest, digest: hashJson(withoutDigest) })
  })
  const metrics = computeMetrics(sealExternalEvaluation({ batch: v.batch, observations, snapshot: bundle }))
  expect(metrics.evidenceClass).toBe("automated-locator-proxy")
  expect(metrics.endToEnd.proxy?.locatorRecall.kind).toBe("applicable")
  expect(metrics.endToEnd.ledger.displayed).toBe(6)
  expect(metrics.endToEnd.ledger.confirmed_known).toBe(4)
  expect(metrics.endToEnd.ledger.duplicate_known).toBe(1)
})

test("source archive admission rejects links, malformed headers, duplicates, and path traversal", () => {
  expect([...admitSourceArchive(tar([{ path: "repo/a.py", body: "pass\n" }])).keys()]).toEqual(["repo/a.py"])
  expect([...admitSourceArchive(Bun.gzipSync(tar([{ path: "repo/a.py", body: "pass\n" }]))).keys()]).toEqual(["repo/a.py"])
  for (const entries of [
    [{ path: "repo/link", body: "target", type: 50 }],
    [{ path: "../escape", body: "x" }],
    [{ path: "repo/.git", body: "metadata" }],
    [{ path: "repo/a", body: "x" }, { path: "repo/a", body: "x" }]
  ]) expect(() => admitSourceArchive(tar(entries))).toThrow()
})

test("fixed Git reconstruction hashes only admitted regular files and creates deterministic source commits", async () => {
  const root = await mkdtemp(join(tmpdir(), "eval-external-git-"))
  try {
    const before = new Map([["LICENSE", Buffer.from("license")], ["src/a.py", Buffer.from("old\n")]])
    const after = new Map([["LICENSE", Buffer.from("license")], ["src/a.py", Buffer.from("new\n")]])
    const first = await reconstructExternalRepository(join(root, "one"), before, after)
    const second = await reconstructExternalRepository(join(root, "two"), before, after)
    expect(first).toEqual(second)
    expect(first.diff).toContain("+new")
    expect(first.diff).not.toContain("-license")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test.each(["swr-bench", "aacr-bench-v2"] as const)("pinned %s import binds source checksums, labels, locators, and excludes leaked annotation fields", async source => {
  const root = await mkdtemp(join(tmpdir(), "eval-external-import-"))
  try {
    const { rows } = await makeImport(root, source)
    const imported = await importExternalSnapshot({ source, input: join(root, "descriptor.json"), out: join(root, "snapshot") })
    const snapshot = await readExternalSnapshot(imported.manifestPath)
    expect(snapshot.digest).toBe(imported.digest)
    expect(snapshot.cases).toHaveLength(1)
    expect(snapshot.cases[0]!.preparation.kind).toBe("ready")
    expect(snapshot.cases[0]!.roots[0]!.root.locationState).toBe("resolved")
    expect(snapshot.cases[0]!.roots[0]!.locations[0]).toEqual({ side: "head", path: "src/a.py", startLine: 1, endLine: 1 })
    const json = JSON.stringify(snapshot)
    expect(json).not.toContain("LEAKED_TITLE")
    expect(json).not.toContain("LEAKED_STATEMENT")
    expect(json).not.toContain("LEAKED_COMMIT_MESSAGE")
    expect(json).not.toContain("LEAKED_REVIEWER")
    expect(json).not.toContain("LEAKED_COMMIT")
    if (source === "aacr-bench-v2") expect(rows).toHaveLength(1)
    expect(hashJson(snapshot.cases[0]!.roots[0]!.root)).toBeTruthy()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("Git reconstruction environment disables ambient config, user protocol, and inherited proxies", () => {
  const env = externalGitEnvironment()
  expect(env.GIT_CONFIG_NOSYSTEM).toBe("1")
  expect(env.GIT_CONFIG_SYSTEM).toBe("/dev/null")
  expect(env.GIT_ATTR_NOSYSTEM).toBe("1")
  expect(env.GIT_PROTOCOL_FROM_USER).toBe("0")
  expect("HTTP_PROXY" in env).toBe(false)
})

test.each(["swr-bench", "aacr-bench-v2"] as const)("%s runner uses the shared engine and reproduces every canonical file", async source => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "eval-external-run-"))
  try {
    await makeImport(root, source)
    const imported = await importExternalSnapshot({ source, input: join(root, "descriptor.json"), out: join(root, "snapshot") })
    const env = { REVIEW_HISTORY_DIRECTORY: join(root, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://localhost/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "fixture-key" }
    let calls = 0
    const outcome = await runExternalEvaluation({ snapshot: imported.manifestPath, configPath: "evals/configs/external-proxy.json", out: join(root, "run") }, { env, review: (input, options) => runReview(input, { ...options, runWorker: async worker => {
      calls++
      const material = await readFile(join(worker.materialDirectory, "head/src/a.py"), "utf8")
      expect(material).toBe("new\n")
      expect(JSON.stringify(worker)).not.toContain("LEAKED")
      return { status: "complete", sessions: [{ name: "discover", status: "complete", text: JSON.stringify({ candidates: [] }), usage: emptyUsage(), durationMs: 1 }], usage: emptyUsage(), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines! }
    } }) })
    expect(outcome.exitCode).toBe(0)
    expect(calls).toBe(1)
    const canonical = await canonicalFiles(join(root, "run"))
    const metrics = await readFile(join(root, "run/metrics.json"), "utf8")
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    await rm(join(root, "snapshot"), { recursive: true })
    await rm(join(root, "run"), { recursive: true })
    await reportEvaluation({ batchId: outcome.batchId, out: join(root, "replayed"), location })
    expect(await canonicalFiles(join(root, "replayed"))).toEqual(canonical)
    expect(canonical["judgements.jsonl"]).toBe("")
    expect(JSON.parse(canonical["external-diagnostics.json"]!).execution).toMatchObject({ scheduled: 1, strictCompletionRate: 1,
      discoverySubmissionState: { empty: 1, nonempty: 0, failed: 0 }, repoFileCount: { count: 1 }, simulatedPublicationAdmitted: 1 })
    expect(canonical["summary.md"]).toContain("Displayed-card locator agreement (strict):")
    const data = await readEvaluation(outcome.batchId, location)
    expect(data.batch.evidenceClass).toBe("automated-locator-proxy")
    expect(JSON.parse(metrics).endToEnd.cleanQuietRate).toEqual({ kind: "not-applicable", reason: "no-clean-cases" })
    expect(JSON.parse(metrics).endToEnd.recheckBalancedAccuracy).toEqual({ kind: "not-applicable", reason: "task-absent" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test.each(["failed", "salvaged"] as const)("external sealing retains batch keeps when execution is %s", async scenario => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "eval-external-batches-"))
  try {
    await makeImport(root, "swr-bench")
    const imported = await importExternalSnapshot({ source: "swr-bench", input: join(root, "descriptor.json"), out: join(root, "snapshot") })
    const env = proxyEnv(root)
    const anchor = { side: "head" as const, path: "src/a.py", startLine: 1, endLine: 1, excerpt: "new" }
    const candidates = Array.from({ length: 7 }, (_, index) => ({ id: "C-" + (index + 1), changeLocation: anchor, citations: [anchor],
      rootCause: "Cause " + Math.min(index, 5), trigger: "Trigger", consequence: "Consequence " + index }))
    const keeps = (batch: typeof candidates) => batch.map(({ id }) => ({ candidateId: id, decision: "keep", reason: "Verified", evidence: [anchor] }))
    const outcome = await runExternalEvaluation({ snapshot: imported.manifestPath, configPath: "evals/configs/external-proxy.json", out: join(root, "run") }, {
      env, review: (input, options) => runReview(input, { ...options, runWorker: async worker => {
        const complete = (name: string, value: unknown) => ({ name, status: "complete" as const, text: JSON.stringify(value), usage: emptyUsage() })
        return {
          status: scenario === "failed" ? "failed" : "timeout", code: scenario === "failed" ? "model-refusal" : "verification-timeout", error: "scripted terminal failure",
          sessions: [complete("discover", { candidates }), complete("verify-0", { verifications: keeps(candidates.slice(0, 4)) }),
            scenario === "salvaged" ? complete("verify-1", { verifications: keeps(candidates.slice(4)) }) :
              { name: "verify-1", status: "failed", code: "model-refusal", error: "scripted second batch failure", usage: emptyUsage() }],
          usage: emptyUsage(), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 1,
          submissions: [], requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines!,
        }
      } }),
    })
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    const { observations } = await readEvaluation(outcome.batchId, location)
    expect(outcome).toMatchObject({ status: "partial", scheduled: 1, completed: 1 })
    const observation = observations[0]!
    const partition = [...partitionExternalOccurrences(observation).values()]
    if (scenario === "failed") {
      expect(observation).toMatchObject({ status: "failed", failureCode: "model-refusal", displayedIds: [], cappedIds: [], duplicateIds: [] })
      expect(partition.filter(stage => stage === "suppressed-by-failure")).toHaveLength(4)
      expect(partition.filter(stage => stage === "verification-unknown")).toHaveLength(3)
    } else {
      expect(observation).toMatchObject({ status: "partial", failureCode: "verification-timeout" })
      expect(observation.displayedIds).toHaveLength(5)
      expect(observation.duplicateIds).toHaveLength(1)
      expect(observation.cappedIds).toHaveLength(1)
      expect(partition).toHaveLength(7)
    }
    await reportEvaluation({ batchId: outcome.batchId, out: join(root, "replayed"), location })
    expect(await canonicalFiles(join(root, "replayed"))).toEqual(await canonicalFiles(join(root, "run")))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("missing source pairs and unsupported AACR sides remain scheduled failures with their root denominators", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "eval-external-missing-"))
  try {
    await makeImport(root, "aacr-bench-v2")
    const descriptor = JSON.parse(await readFile(join(root, "descriptor.json"), "utf8"))
    descriptor.pairs = []
    await writeFile(join(root, "descriptor.json"), JSON.stringify(descriptor))
    const imported = await importExternalSnapshot({ source: "aacr-bench-v2", input: join(root, "descriptor.json"), out: join(root, "snapshot") })
    expect(imported.failed).toBe(1)
    const env = { REVIEW_HISTORY_DIRECTORY: join(root, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://localhost/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "fixture-key" }
    let calls = 0
    const outcome = await runExternalEvaluation({ snapshot: imported.manifestPath, configPath: "evals/configs/external-proxy.json", out: join(root, "run") }, { env, review: async () => { calls++; throw new Error("must not execute missing source") } })
    expect(outcome.exitCode).toBe(1)
    expect(outcome.failed).toBe(1)
    expect(calls).toBe(0)
    const metrics = JSON.parse(await readFile(join(root, "run/metrics.json"), "utf8"))
    expect(metrics.counts.scheduled).toBe(1)
    expect(metrics.endToEnd.pooledCapture.scheduled).toBe(1)
    expect(metrics.endToEnd.pooledCapture.captured).toBe(0)
    expect(metrics.endToEnd.cleanQuietRate).toEqual({ kind: "not-applicable", reason: "no-clean-cases" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("missing source archive files preserve their cases as failed import slots", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "eval-external-archive-missing-"))
  try {
    await makeImport(root, "aacr-bench-v2")
    await rm(join(root, "before.tar"))
    const imported = await importExternalSnapshot({ source: "aacr-bench-v2", input: join(root, "descriptor.json"), out: join(root, "snapshot") })
    expect(imported.cases).toBe(1)
    expect(imported.failed).toBe(1)
    const snapshot = await readExternalSnapshot(imported.manifestPath)
    expect(snapshot.cases[0]!.preparation).toEqual({ kind: "failed", reason: "missing-source-archive" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("AACR locators outside the fixed PR diff remain unresolved in the frozen denominator", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "eval-external-aacr-unmapped-"))
  try {
    await makeImport(root, "aacr-bench-v2")
    const descriptor = JSON.parse(await readFile(join(root, "descriptor.json"), "utf8"))
    const record = JSON.parse((await readFile(join(root, "dataset.jsonl"), "utf8")).trim())
    record.from_line = 20
    record.to_line = 20
    const dataset = Buffer.from(`${JSON.stringify(record)}\n`)
    await writeFile(join(root, "dataset.jsonl"), dataset)
    descriptor.dataset.sha256 = awaitHash(dataset)
    descriptor.dataset.bytes = dataset.length
    await writeFile(join(root, "descriptor.json"), JSON.stringify(descriptor))
    const imported = await importExternalSnapshot({ source: "aacr-bench-v2", input: join(root, "descriptor.json"), out: join(root, "snapshot") })
    expect(imported.failed).toBe(0)
    const snapshot = await readExternalSnapshot(imported.manifestPath)
    expect(snapshot.cases[0]!.roots[0]!.root.locationState).toBe("location-unresolved")
    expect(snapshot.cases[0]!.roots[0]!.diagnostic).toBe("location-outside-fixed-source")
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function canonicalFiles(directory: string) {
  const names = (await readdir(directory, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name).sort()
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(directory, name), "utf8")])))
}

test("external current contracts reject v1 and official fields on local fixtures", () => {
  expect(externalImportSchema.safeParse({ schemaVersion: 1 }).success).toBe(false)
  expect(repositoryPairsSchema.safeParse({ schemaVersion: 1, pairs: [] }).success).toBe(false)
  expect(externalSnapshotSchema.safeParse({ externalSnapshotSchema: 1 }).success).toBe(false)
  for (const key of Object.keys(externalLimits)) for (const value of [0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) expect(externalLimitSchema.safeParse({ ...externalLimits, [key]: value }).success).toBe(false)
  expect(externalLimitSchema.parse({ ...externalLimits, fileBytes: 1024 }).fileBytes).toBe(1024)
  expect(externalLimitSchema.safeParse({ ...externalLimits, expandedBytes: 1 }).success).toBe(false)
})

test("production authentication rejects a self-consistent synthetic dataset claiming the real upstream revision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eval-forged-official-"))
  try {
    await makeImport(directory, "swr-bench")
    const descriptor = JSON.parse(await readFile(join(directory, "descriptor.json"), "utf8"))
    descriptor.kind = "official"; descriptor.upstream = "ZZR0/SWRench"; descriptor.revision = DATASET_PINS[0]!.revision
    descriptor.license = { spdxId: "MIT", text: "A synthetic MIT license" }
    await writeFile(join(directory, "descriptor.json"), JSON.stringify(descriptor))
    await expect(importExternalSnapshot({ source: "swr-bench", input: join(directory, "descriptor.json"), out: join(directory, "snapshot") })).rejects.toThrow("complete authenticated upstream pin")
    descriptor.kind = "local-unverified"
    expect(externalImportSchema.safeParse(descriptor).success).toBe(false)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("pure authentication accepts only the injected pin and independently approved projection", () => {
  const pin = { ...DATASET_PINS[0]!, bytes: 42, sha256: hashJson("fixture") }
  const input = { source: pin.source, revision: pin.revision, bytes: pin.bytes, sha256: pin.sha256, licenseSpdx: pin.licenseSpdx, licenseSha256: pin.licenseSha256 }
  expect(authenticateDataset(input, [pin])).toEqual(pin)
  expect(() => authenticateDataset(input)).toThrow()
  const receipt = { ...SOURCE_RECEIPTS[0]!, datasetPinDigest: hashJson(pin), projectionDigest: hashJson("fixture projection") }
  expect(authenticateProjection({ datasetPinDigest: hashJson(pin), caseId: receipt.caseId, projectionDigest: receipt.projectionDigest }, [receipt]).receipt).toEqual(receipt)
  expect(() => authenticateProjection({ datasetPinDigest: hashJson(pin), caseId: receipt.caseId, projectionDigest: hashJson("forged") }, [receipt])).toThrow()
})

test("AACR ranges permit interior blanks and reject all blanks, unsupported ranges, and phantom EOF", () => {
  const head = new Map([["src/a.py", Buffer.from("first\n\nthird\n \n")]])
  const fixed = [{ side: "head" as const, path: "src/a.py", startLine: 3, endLine: 4 }]
  const resolve = (startLine: number, endLine: number) => resolveAacrRange({ location: { side: "head", path: "src/a.py", startLine, endLine }, head, fixed })
  expect(resolve(1, 3).locations).toHaveLength(1)
  expect(resolve(2, 2).diagnostic).toBe("location-outside-fixed-source")
  expect(resolve(4, 4).diagnostic).toBe("location-outside-fixed-source")
  expect(resolve(5, 5).diagnostic).toBe("location-outside-fixed-source")
  expect(resolve(1, 1).diagnostic).toBe("snippet-not-in-fixed-pr-diff")
})

test("SWR exact fragments handle headings, fences, pathless additions, deletions, ambiguity, and budgets", () => {
  const before = new Map([["src/a.py", Buffer.from("first\nold\nlast\n")]])
  const head = new Map([["src/a.py", Buffer.from("first\nnew\nlast\n")]])
  const fixed = ["head", "merge-base"].map(side => ({ side: side === "head" ? "head" as const : "merge-base" as const, path: "src/a.py", startLine: 2, endLine: 2 }))
  const resolve = (snippet: string | null) => resolveSwrSnippet({ snippet, before, head, fixed })
  for (const snippet of ["path: src/a.py\n@@ -1,3 +1,3 @@\n first\n-old\n+new\n last", "```diff\nsrc/a.py:\n+new\n```", "+new", "new"]) expect(resolve(snippet).locations).toEqual([{ side: "head", path: "src/a.py", startLine: snippet.includes(" first") ? 1 : 2, endLine: snippet.includes(" first") ? 3 : 2 }])
  expect(resolve("-old").locations[0]!.side).toBe("merge-base")
  expect(resolve(null).diagnostic).toBe("missing-introducing-snippet")
  expect(resolve("x".repeat(128 * 1024 + 1)).diagnostic).toBe("mapping-budget-exhausted")
  expect(resolve("not present").diagnostic).toBe("snippet-not-in-fixed-pr-diff")
  expect(resolveSwrSnippet({ snippet: "new", before, head: new Map([...head, ["src/b.py", head.get("src/a.py")!]]), fixed: [...fixed, { ...fixed[0]!, path: "src/b.py" }] }).diagnostic).toBe("ambiguous-snippet")
})

test("candidate partition rejects contradictory membership, unknown references, and fabricated rejections", () => {
  const observation = vector().observation(0), candidate = observation.candidates[0]!
  const valid = { ...observation, verifications: [{ candidateId: candidate.id, decision: "keep" as const, reason: "kept", evidence: [candidate.changeLocation] }] }
  expect(partitionExternalOccurrences(valid).get(candidate.id)).toBe("displayed")
  expect(() => partitionExternalOccurrences({ ...valid, cappedIds: [candidate.id] })).toThrow()
  expect(() => partitionExternalOccurrences({ ...valid, displayedIds: ["outside"] })).toThrow()
  expect(() => partitionExternalOccurrences({ ...valid, verifications: [{ candidateId: candidate.id, decision: "reject", reason: "rejected", evidence: [candidate.changeLocation] }] })).toThrow()
  expect(() => partitionExternalOccurrences({ ...valid, candidateCap: [candidate] })).toThrow()
  expect(() => partitionExternalOccurrences({ ...valid, displayedIds: [] })).toThrow()
  expect(partitionExternalOccurrences({ ...valid, status: "budget-truncated", displayedIds: [] }).get(candidate.id)).toBe("suppressed-by-failure")
  expect(partitionExternalOccurrences({ ...observation, status: "failed", displayedIds: [], verifications: [] }).get(candidate.id)).toBe("verification-unknown")
})

test("diverged DAG isolates PR changes and preserves base rule authority and three distinct AACR roots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eval-diverged-"))
  try {
    const source = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
    const mergeBase = new Map([["src/api/providers/openai.ts", Buffer.from(source)], ["REVIEW.md", Buffer.from("old rule")], [".gitattributes", Buffer.from("old attr")]])
    const before = new Map([...mergeBase, ["REVIEW.md", Buffer.from("base authority")], [".gitattributes", Buffer.from("*.ts -diff\n")]])
    for (let i = 0; i < 300; i++) before.set(`unrelated/${i}.txt`, Buffer.from("base-only divergence"))
    const headLines = source.trimEnd().split("\n"); headLines[16] = "changed 17"; headLines[38] = "changed 39"
    const head = new Map([...mergeBase, ["src/api/providers/openai.ts", Buffer.from(headLines.join("\n") + "\n")]])
    const prepared = await reconstructExternalRepository(join(directory, "repo"), before, head, mergeBase)
    expect(prepared.changedFiles).toBe(1)
    expect(prepared.changedLines).toBe(4)
    expect(prepared.diff).not.toContain("unrelated/")
    const baseRule = Bun.spawnSync(["git", "-C", join(directory, "repo"), "show", `${prepared.baseSha}:REVIEW.md`], { env: externalGitEnvironment(), stdout: "pipe" })
    expect(new TextDecoder().decode(baseRule.stdout)).toBe("base authority")
    const baseAttributes = Bun.spawnSync(["git", "-C", join(directory, "repo"), "show", `${prepared.baseSha}:.gitattributes`], { env: externalGitEnvironment(), stdout: "pipe" })
    expect(new TextDecoder().decode(baseAttributes.stdout)).toBe("*.ts -diff\n")
    const roots = [17, 39, 39].map(line => resolveAacrRange({ location: { side: "head", path: "src/api/providers/openai.ts", startLine: line, endLine: line }, head, fixed: prepared.fixed }))
    expect(roots.map(r => r.locations.length)).toEqual([1, 1, 1])
    expect(new Set(roots.map((_r, i) => hashJson(["annotation", i]))).size).toBe(3)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const proxyEnv = (directory: string) => ({ REVIEW_HISTORY_DIRECTORY: join(directory, "store"), REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://localhost/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "fixture-key" })

for (const source of ["swr-bench", "aacr-bench-v2"] as const) test.each(["failed", "missing-source", "unresolved-location", "interrupted"] as const)(`${source} %s journal replays the complete canonical file set`, async scenario => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "eval-replay-matrix-"))
  try {
    await makeImport(directory, source)
    const descriptorPath = join(directory, "descriptor.json")
    const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"))
    if (scenario === "missing-source") descriptor.pairs = []
    if (scenario === "unresolved-location") {
      const dataset = JSON.parse((await readFile(join(directory, "dataset.jsonl"), "utf8")).trim())
      if (source === "swr-bench") dataset.changes[0].change_introducing.code_snippet = "not present in source"
      else { dataset.from_line = 999; dataset.to_line = 999 }
      const bytes = Buffer.from(JSON.stringify(dataset) + "\n")
      await writeFile(join(directory, "dataset.jsonl"), bytes)
      descriptor.dataset = { ...descriptor.dataset, sha256: awaitHash(bytes), bytes: bytes.length }
    }
    await writeFile(descriptorPath, JSON.stringify(descriptor))
    const imported = await importExternalSnapshot({ source, input: descriptorPath, out: join(directory, "snapshot") })
    const outcome = await runExternalEvaluation({ snapshot: imported.manifestPath, configPath: "evals/configs/external-proxy.json", out: join(directory, "run") }, { env: proxyEnv(directory), review: async () => { throw new Error("scripted execution failure\nwith control text") } })
    const location = await resolveStoreLocation({ env: proxyEnv(directory), forbiddenCheckouts: [] })
    let batchId = outcome.batchId
    if (scenario === "interrupted") {
      const data = await readEvaluation(batchId, location)
      batchId = randomUUID()
      const batch = frozenBatchSchema.parse({ ...data.batch, batchId })
      const journal = await openJournal({ location, scope: { kind: "eval", batchId }, secrets: [], deadlineEpochMs: Date.now() + 60_000 })
      for (const event of externalReplayEvents(batchId, data.externalSnapshot!)) await journal.append({ kind: "observation-run-finished", evidence: event })
      await journal.append({ kind: "batch-started", batch })
      await journal.close()
      await reportEvaluation({ batchId, out: join(directory, "interrupted"), location })
    }
    const original = await canonicalFiles(join(directory, scenario === "interrupted" ? "interrupted" : "run"))
    expect(Object.keys(original)).toEqual(["batch.json", "cases.jsonl", "external-diagnostics.json", "external-snapshot.json", "judgements.jsonl", "metrics.json", "normalized-cases.jsonl", "summary.md"])
    expect(original["judgements.jsonl"]).toBe("")
    await rm(join(directory, "snapshot"), { recursive: true })
    await rm(join(directory, "run"), { recursive: true })
    if (scenario === "interrupted") await rm(join(directory, "interrupted"), { recursive: true })
    await reportEvaluation({ batchId, out: join(directory, "replayed"), location })
    expect(await canonicalFiles(join(directory, "replayed"))).toEqual(original)
    const data = await readEvaluation(batchId, location), bundle = data.externalSnapshot!
    const events = externalReplayEvents(batchId, bundle)
    expect(loadExternalReplayEvents(events, data.batch)).toEqual(bundle)
    expect(() => loadExternalReplayEvents(events.slice(0, -1), data.batch)).toThrow()
    expect(() => loadExternalReplayEvents([events[0], events[1], events[1], events.at(-1)], data.batch)).toThrow()
    const altered = structuredClone(events)
    const chunk = altered[1]!
    if (chunk.kind === "external-snapshot-chunk") { chunk.cases[0]!.caseKind = "clean"; chunk.digest = hashJson(chunk.cases) }
    expect(() => loadExternalReplayEvents(altered, data.batch)).toThrow()
    const reordered = structuredClone(events)
    if (reordered[1]?.kind === "external-snapshot-chunk") reordered[1].ordinal++
    expect(() => loadExternalReplayEvents(reordered, data.batch)).toThrow()
    const forged = structuredClone(bundle)
    forged.provenance = { kind: "official-authenticated", datasetPinDigest: hashJson(DATASET_PINS[0]), sourceReceiptDigests: [hashJson("forged")] }
    expect(() => externalReplayEvents(batchId, forged)).toThrow()
    const badBatch = frozenBatchSchema.parse({ ...data.batch, cases: data.batch.cases.map(c => ({ ...c, caseKind: "clean", roots: [] })) })
    expect(() => sealExternalEvaluation({ batch: badBatch, observations: [], snapshot: bundle })).toThrow()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("large full snapshots select bounded slices and twenty independent groups replay without an eight-case cap", async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "eval-external-scale-"))
  try {
    await makeImport(directory, "aacr-bench-v2")
    const descriptorPath = join(directory, "descriptor.json"), descriptor = JSON.parse(await readFile(descriptorPath, "utf8"))
    descriptor.pairs = []
    await writeFile(descriptorPath, JSON.stringify(descriptor))
    const imported = await importExternalSnapshot({ source: "aacr-bench-v2", input: descriptorPath, out: join(directory, "snapshot") })
    const snapshot = await readExternalSnapshot(imported.manifestPath)
    const cases = Array.from({ length: 20 }, (_, i) => ({ ...snapshot.cases[0]!, caseId: hashJson(i), originalBase: hashJson([i, "base"]).slice(0, 40), originalHead: hashJson([i, "head"]).slice(0, 40), familyId: `case-${i}`, leakageGroup: `acme/repo-${i}`, repository: `acme/repo-${i}`, roots: snapshot.cases[0]!.roots.map(r => ({ ...r, root: { ...r.root, rootId: hashJson([i, r.root.rootId]) }, diagnostic: i === 19 ? "x".repeat(5 * 1024 * 1024) : r.diagnostic })) }))
    const { digest: _digest, ...oldBody } = snapshot
    const body = { ...oldBody, population: { cases: 20, roots: 20 }, cases }
    const full = externalSnapshotSchema.parse({ ...body, digest: hashJson(body) })
    expect(Buffer.byteLength(canonicalJson(full))).toBeGreaterThan(4 * 1024 * 1024)
    const path = join(directory, "large.json")
    await writeFile(path, canonicalJson(full))
    const out = await runExternalEvaluation({ snapshot: path, caseId: cases[0]!.caseId, configPath: "evals/configs/external-proxy.json", out: join(directory, "small") }, { env: proxyEnv(directory) })
    expect(out.scheduled).toBe(1)
    const location = await resolveStoreLocation({ env: proxyEnv(directory), forbiddenCheckouts: [] })
    const selected = await readEvaluation(out.batchId, location)
    expect(selected.externalSnapshot!.cases).toHaveLength(1)
    expect(Buffer.byteLength(canonicalJson(selected.externalSnapshot))).toBeLessThan(1024 * 1024)
    const chunkCases = cases.map(c => ({ ...c, roots: c.roots.map(r => ({ ...r, diagnostic: "x".repeat(64 * 1024) })) }))
    const chunkBody = { ...body, cases: chunkCases }
    const chunkSnapshot = externalSnapshotSchema.parse({ ...chunkBody, digest: hashJson(chunkBody) })
    const chunkBundle = externalReplayBundle(chunkSnapshot, chunkSnapshot.cases)
    const chunkBatch = frozenBatchSchema.parse({ ...selected.batch, truthDigest: hashJson(externalSnapshotBinding(chunkBundle)), cases: cases.map(c => ({ ...selected.batch.cases[0]!, caseId: c.caseId, baseSha: c.originalBase, headSha: c.originalHead, familyId: c.familyId, leakageGroup: c.leakageGroup })), schedule: cases.map((c, i) => ({ ...selected.batch.schedule[0]!, caseId: c.caseId, observationId: hashJson(["chunk", i]) })) })
    const chunkEvents = externalReplayEvents(chunkBatch.batchId, chunkBundle)
    expect(chunkEvents.filter(e => e.kind === "external-snapshot-chunk").length).toBeGreaterThan(1)
    expect(chunkEvents.every(e => Buffer.byteLength(canonicalJson({ kind: "observation-run-finished", evidence: e })) <= 1024 * 1024)).toBe(true)
    expect(loadExternalReplayEvents(chunkEvents, chunkBatch)).toEqual(chunkBundle)
    expect(() => loadExternalReplayEvents([chunkEvents[0], chunkEvents[2], chunkEvents[1], ...chunkEvents.slice(3)], chunkBatch)).toThrow()
    cases[19]!.roots[0]!.diagnostic = "mapping-awaits-fixed-source"
    const smallerBody = { ...body, cases }
    await writeFile(path, canonicalJson({ ...smallerBody, digest: hashJson(smallerBody) }))
    const twenty = await runExternalEvaluation({ snapshot: path, limit: 20, configPath: "evals/configs/external-proxy.json", out: join(directory, "twenty") }, { env: proxyEnv(directory) })
    expect(twenty.scheduled).toBe(20)
    const data = await readEvaluation(twenty.batchId, location)
    expect(new Set(data.batch.cases.map(c => c.leakageGroup)).size).toBe(20)
    expect(new Set(data.batch.cases.map(c => `${c.baseSha}:${c.headSha}`)).size).toBe(20)
    expect(validateBatchFrameSize(data.batch)).toBeLessThan(4 * 1024 * 1024)
    await reportEvaluation({ batchId: twenty.batchId, out: join(directory, "replayed"), location })
    expect(await canonicalFiles(join(directory, "replayed"))).toEqual(await canonicalFiles(join(directory, "twenty")))
    for (const limit of ["01", "1.0", "1e1", "0", "-1", "21", "NaN"]) await expect(runExternalEvaluation({ snapshot: path, limit, configPath: "evals/configs/external-proxy.json", out: join(directory, "invalid") }, { env: proxyEnv(directory) })).rejects.toThrow("canonical integer")
    await expect(runExternalEvaluation({ snapshot: path, caseId: cases[0]!.caseId, limit: 1, configPath: "evals/configs/external-proxy.json", out: join(directory, "invalid") }, { env: proxyEnv(directory) })).rejects.toThrow("mutually exclusive")
    await expect(runExternalEvaluation({ snapshot: path, caseId: hashJson("unknown"), configPath: "evals/configs/external-proxy.json", out: join(directory, "invalid") }, { env: proxyEnv(directory) })).rejects.toThrow("matched no")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

function proxyCounterexample(input: { roots: [number, number][]; displayed: [string, number][]; suppressed: [string, number, "publication-cap" | "display-dedup" | "verification-unknown" | "verification-reject" | "candidate-cap"][]; tolerance: number }) {
  const v = vector(), slot = v.batch.schedule[0]!, original = v.observation(0), root = v.batch.cases[0]!.roots[0]!
  const caseId = hashJson("counterexample")
  const roots = input.roots.map(([startLine, endLine], i) => ({ root: { ...root, rootId: `r${i + 1}` }, locations: [{ side: "head", path: "A.java", startLine, endLine }], diagnostic: null, mappingMethod: "aacr-range" }))
  const body = { externalSnapshotSchema: 2, source: "swr-bench", provenance: { kind: "local-unverified" }, licenseSha256: hashJson("license"), datasetDigest: hashJson("dataset"), datasetBytes: 1, importDigest: hashJson("descriptor"), population: { cases: 1, roots: roots.length }, limits: externalLimits, matcherVersion: "hungarian-displayed-first-v2", mappingPolicy: "fixed-pr-exact-v2", tolerantDistance: input.tolerance, cases: [{ caseId, familyId: "family", leakageGroup: "acme/example", repository: "acme/example", originalBase: "a".repeat(40), originalHead: "b".repeat(40), caseKind: "defect", roots, material: null, preparation: { kind: "failed", reason: "fixture" } }] }
  const snapshot = externalSnapshotSchema.parse({ ...body, digest: hashJson(body) }), bundle = externalReplayBundle(snapshot, snapshot.cases)
  const batch = frozenBatchSchema.parse({ ...v.batch, evidenceClass: "automated-locator-proxy", adapterVersion: "swr-bench-v2", matcherVersion: snapshot.matcherVersion, suite: "external-local:swr-bench", truthDigest: hashJson(externalSnapshotBinding(bundle)), cases: [{ ...v.batch.cases[0]!, caseId, leakageGroup: "acme/example", roots: roots.map(r => r.root) }], schedule: [{ ...slot, caseId }] })
  const candidate = (id: string, line: number) => ({ ...original.candidates[0]!, id, changeLocation: { ...original.candidates[0]!.changeLocation, startLine: line, endLine: id === "wide-unknown" ? line + 2 : line } })
  const candidates = [...input.displayed.map(([id, line]) => candidate(id, line)), ...input.suppressed.filter(([, , stage]) => stage !== "candidate-cap").map(([id, line]) => candidate(id, line))]
  const observationBody = { ...original, candidates, candidateCap: input.suppressed.filter(([, , stage]) => stage === "candidate-cap").map(([id, line]) => candidate(id, line)), candidateDigest: hashJson(candidates), displayedIds: input.displayed.map(([id]) => id), cappedIds: input.suppressed.filter(([, , stage]) => stage === "publication-cap").map(([id]) => id), duplicateIds: input.suppressed.filter(([, , stage]) => stage === "display-dedup").map(([id]) => id), verifications: candidates.map(c => ({ candidateId: c.id, decision: input.suppressed.find(([id]) => id === c.id)?.[2] === "verification-reject" ? "reject" : input.suppressed.find(([id]) => id === c.id)?.[2] === "verification-unknown" ? "unknown" : "keep", reason: "Fixture decision", evidence: [c.changeLocation] })), evidence: { externalSnapshot: externalSnapshotBinding(bundle), "versions.json": { program: batch.provenance.programDigest, discoverPrompt: batch.provenance.promptDigests.discovery, verifyPrompt: batch.provenance.promptDigests.verification } } }
  const { digest: _digest, ...withoutDigest } = observationBody
  const observation = observationSchema.parse({ ...withoutDigest, digest: hashJson(withoutDigest) })
  const sealed = sealExternalEvaluation({ batch, observations: [observation], snapshot: bundle })
  return { sealed, metrics: computeMetrics(sealed) }
}

test("strict and tolerant counterexamples conserve displayed metrics across suppression stages", () => {
  const fixtures = [
    { roots: [[10, 10], [12, 12]], displayed: [["c_disp2", 10], ["c_disp1", 11]], tolerance: 1 },
    { roots: [[10, 11], [11, 12]], displayed: [["b_only", 10], ["c_wide", 11]], tolerance: 0 }
  ] satisfies Omit<Parameters<typeof proxyCounterexample>[0], "suppressed">[]
  const projection = (m: ReturnType<typeof proxyCounterexample>["metrics"]) => canonicalJson({ capture: m.endToEnd.capture, pooledCapture: m.endToEnd.pooledCapture, groundedValidity: m.endToEnd.groundedValidity, ledger: [m.endToEnd.ledger.displayed, m.endToEnd.ledger.confirmed_known, m.endToEnd.ledger.duplicate_known, m.endToEnd.ledger.false_positive], proxy: m.endToEnd.proxy })
  for (const fixture of fixtures) {
    const expected = proxyCounterexample({ ...fixture, suppressed: [] })
    expect(expected.metrics.endToEnd.proxy!.locatorValidityTolerant).toEqual({ kind: "applicable", value: { numerator: "1", denominator: "1" } })
    expect(expected.sealed.cases[0]!.attempts[0]!.occurrences.filter(o => o.tolerantDisposition?.kind === "known")).toHaveLength(2)
    for (const stage of ["publication-cap", "display-dedup", "verification-unknown", "verification-reject", "candidate-cap"] as const) for (const reverse of [false, true]) {
      const current = proxyCounterexample({ ...fixture, displayed: reverse ? [...fixture.displayed].reverse() : fixture.displayed, suppressed: [["a_rej", 12, stage], ["extra", 11, stage]] })
      expect(projection(current.metrics)).toBe(projection(expected.metrics))
      if (!fixture.tolerance) expect(current.metrics.endToEnd.verificationFalseKillRate).toEqual({ kind: "applicable", value: { numerator: "0", denominator: "1" } })
    }
  }
  expect(proxyCounterexample({ ...fixtures[0]!, suppressed: [] }).metrics.endToEnd.pooledCapture).toMatchObject({ captured: 1, scheduled: 2 })
})

test("external candidate digests remain valid after redacting multiline free text", async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "eval-external-redact-"))
  try {
    await makeImport(directory, "aacr-bench-v2")
    const imported = await importExternalSnapshot({ source: "aacr-bench-v2", input: join(directory, "descriptor.json"), out: join(directory, "snapshot") })
    const result = await runExternalEvaluation({ snapshot: imported.manifestPath, configPath: "evals/configs/external-proxy.json", out: join(directory, "run") }, { env: proxyEnv(directory), review: (input, options) => runReview(input, { ...options, runWorker: async worker => {
      const ref = { side: "head", path: "src/a.py", startLine: 1, endLine: 1, excerpt: "new" }
      const candidate = { id: "C-1", changeLocation: ref, trigger: "trigger\nmultiline", consequence: "consequence\twith control", rootCause: "fixture cause", citations: [ref] }
      return { status: "complete", sessions: [{ name: "discover", status: "complete", text: JSON.stringify({ candidates: [candidate] }), usage: emptyUsage(), durationMs: 1 }, { name: "verify", status: "complete", text: JSON.stringify({ verifications: [{ candidateId: "C-1", decision: "keep", reason: "verified\nagainst source", evidence: [ref] }] }), usage: emptyUsage(), durationMs: 1 }], usage: emptyUsage(), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 1, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: worker.phaseDeadlines! }
    } }) })
    const location = await resolveStoreLocation({ env: proxyEnv(directory), forbiddenCheckouts: [] })
    const data = await readEvaluation(result.batchId, location), observation = data.observations[0]!
    expect(observation.candidates).toHaveLength(1)
    expect(observation.candidates[0]!.trigger).toBe("triggermultiline")
    expect(observation.candidateDigest).toBe(hashJson(observation.candidates))
    expect(observationSchema.parse(observation)).toEqual(observation)
    await reportEvaluation({ batchId: result.batchId, location, out: join(directory, "replayed") })
    expect(await canonicalFiles(join(directory, "replayed"))).toEqual(await canonicalFiles(join(directory, "run")))
  } finally { await rm(directory, { recursive: true, force: true }) }
})


test("unknown verification compatible with a rejected root makes false-kill safety unavailable", () => {
  const result = proxyCounterexample({ roots: [[10, 10], [12, 12]], displayed: [], suppressed: [["wide-unknown", 10, "verification-unknown"], ["rejected", 12, "verification-reject"]], tolerance: 0 })
  expect(result.metrics.endToEnd.verificationFalseKillRate).toEqual({ kind: "unavailable", reason: "unknown-verification" })
})


test("production receipts reject a self-rehashed official projection", () => {
  const pin = DATASET_PINS[0]!, receipt = SOURCE_RECEIPTS.find(r => r.datasetPinDigest === hashJson(pin))!
  const root = vector().batch.cases[0]!.roots[0]!
  expect(() => validateExternalProvenance({ source: pin.source, provenance: { kind: "official-authenticated", datasetPinDigest: hashJson(pin), sourceReceiptDigests: [hashJson(receipt)] }, datasetDigest: pin.sha256, datasetBytes: pin.bytes, licenseSha256: pin.licenseSha256, population: { cases: pin.cases, roots: pin.roots }, cases: [{ caseId: receipt.caseId, familyId: "forged-family", leakageGroup: receipt.repository, repository: receipt.repository, originalBase: receipt.originalBase, originalHead: receipt.originalHead, caseKind: "defect", roots: [{ root, locations: [{ side: "head", path: "forged.py", startLine: 1, endLine: 1 }], diagnostic: null, mappingMethod: "explicit-hunk" }], material: receipt.material, preparation: { kind: "ready", baseSha: receipt.originalBase, headSha: receipt.originalHead, mergeBaseSha: receipt.material.originalMergeBase } }] })).toThrow("approved source receipt")
})


test("SWR standalone top-level paths and old-side file boundaries cannot inherit an earlier path", () => {
  const before = new Map([["requirements.txt", Buffer.from("old\n")], ["other.txt", Buffer.from("removed\n")]])
  const head = new Map([["requirements.txt", Buffer.from("new\n")], ["other.txt", Buffer.from("\n")]])
  const fixed = [{ side: "head" as const, path: "requirements.txt", startLine: 1, endLine: 1 }, { side: "merge-base" as const, path: "other.txt", startLine: 1, endLine: 1 }]
  const result = resolveSwrSnippet({ before, head, fixed, snippet: "requirements.txt:\n@@ -1 +1 @@\n-old\n+new\n--- a/other.txt\n@@ -1 +0,0 @@\n-removed" })
  expect(result.diagnostic).toBeNull()
  expect(result.locations).toEqual([{ side: "head", path: "requirements.txt", startLine: 1, endLine: 1 }, { side: "merge-base", path: "other.txt", startLine: 1, endLine: 1 }])
})
