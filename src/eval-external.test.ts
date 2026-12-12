import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, realpath } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hashJson } from "./canonical-json"
import { admitSourceArchive, externalGitEnvironment, externalLimits, externalSnapshotSchema, importExternalSnapshot, reconstructExternalRepository, readExternalSnapshot, sealExternalEvaluation, snippetLocations } from "./eval-external"
import { matchLocators } from "./eval-locator"
import { digestSchema } from "./identity"
import { vector } from "./fixtures/eval"
import { computeMetrics } from "./eval-metrics"
import { observationSchema } from "./eval-contracts"
import { reportEvaluation, runExternalEvaluation, readEvaluation } from "./eval"
import { resolveStoreLocation } from "./local-store"
import { runReview } from "./review"
import { emptyReadBudget } from "./runtime/contracts"
import { emptyUsage } from "./usage"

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
  const ref = (path: string, content: Uint8Array) => ({ path, sha256: digestSchema.parse(awaitHash(content)) })
  const pair = {
    repository: repo, baseSha, headSha, license: { spdxId: license, text: licenseText },
    before: ref("before.tar", before), after: ref("after.tar", after)
  }
  const descriptor = {
    schemaVersion: 1, source, upstream: source === "swr-bench" ? "ZZR0/SWRench" : "Alibaba-Aone/aacr-bench",
    revision, license: { spdxId: license, text: `Pinned ${license} dataset license text.` },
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
    caseId: hashJson(caseId), familyId: "family", leakageGroup: "family", repository: "acme/example", originalBase: "a".repeat(40), originalHead: "b".repeat(40), caseKind, roots: roots.map(r => ({ root: r, locations: [{ side: "head" as const, path: "A.java", startLine: 1, endLine: 1 }], diagnostic: null })),
    preparation: { kind: "failed" as const, reason: "fixture source omitted" }
  })
  const body = {
    externalSnapshotSchema: 1 as const, source: "swr-bench" as const, upstream: "ZZR0/SWRench", revision: "67ae1d4395ac05f800d62b0e13678eadeb9fa5c7",
    license: { spdxId: "MIT", text: "MIT dataset license" }, datasetDigest: hashJson("dataset"), importDigest: hashJson("import"), limits: externalLimits,
    matcherVersion: "hungarian-overlap-distance-v1", tolerantDistance: 3,
    cases: [caseSchema("defect", "defect", [{ ...root, locationState: "resolved", paths: ["A.java"] }]), caseSchema("normal", "clean", [])]
  }
  const snapshot = externalSnapshotSchema.parse({ ...body, digest: hashJson(body) })
  const caseIds = { defect: hashJson("defect"), normal: hashJson("normal") }
  for (const c of v.batch.cases) c.caseId = c.caseId === "defect" ? caseIds.defect : caseIds.normal
  for (const s of v.batch.schedule) s.caseId = s.caseId === "defect" ? caseIds.defect : caseIds.normal
  v.batch.evidenceClass = "automated-locator-proxy"
  v.batch.adapterVersion = "swr-bench-v1"
  v.batch.matcherVersion = snapshot.matcherVersion
  v.batch.suite = "external:swr-bench"
  v.batch.truthDigest = snapshot.digest
  v.batch.cases[0]!.roots = [{ ...root, locationState: "resolved", paths: ["A.java"] }]
  const observations = v.batch.schedule.map((slot, index) => {
    const original = v.observation(index), candidates = index === 0 ? [original.candidates[0]!, { ...original.candidates[0]!, id: "C-2" }] : original.candidates
    const body = { ...original, candidates, displayedIds: candidates.map(c => c.id), candidateDigest: hashJson(candidates), evidence: { externalSnapshot: { digest: snapshot.digest, matcherVersion: snapshot.matcherVersion } } }
    const { digest: _digest, ...withoutDigest } = body
    return observationSchema.parse({ ...withoutDigest, digest: hashJson(withoutDigest) })
  })
  const metrics = computeMetrics(sealExternalEvaluation({ batch: v.batch, observations, snapshot }))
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

test("external runner uses the shared engine, freezes failed slots, and replays after original files are deleted", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "eval-external-run-"))
  try {
    await makeImport(root, "aacr-bench-v2")
    const imported = await importExternalSnapshot({ source: "aacr-bench-v2", input: join(root, "descriptor.json"), out: join(root, "snapshot") })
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
    const metrics = await readFile(join(root, "run/metrics.json"), "utf8")
    const location = await resolveStoreLocation({ env, forbiddenCheckouts: [] })
    await rm(join(root, "snapshot"), { recursive: true })
    await rm(join(root, "run"), { recursive: true })
    await reportEvaluation({ batchId: outcome.batchId, out: join(root, "replayed"), location })
    expect(await readFile(join(root, "replayed/metrics.json"), "utf8")).toBe(metrics)
    const data = await readEvaluation(outcome.batchId, location)
    expect(data.batch.evidenceClass).toBe("automated-locator-proxy")
    expect(JSON.parse(metrics).endToEnd.cleanQuietRate).toEqual({ kind: "not-applicable", reason: "no-clean-cases" })
    expect(JSON.parse(metrics).endToEnd.recheckBalancedAccuracy).toEqual({ kind: "not-applicable", reason: "task-absent" })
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
    await writeFile(join(root, "descriptor.json"), JSON.stringify(descriptor))
    const imported = await importExternalSnapshot({ source: "aacr-bench-v2", input: join(root, "descriptor.json"), out: join(root, "snapshot") })
    expect(imported.failed).toBe(0)
    const snapshot = await readExternalSnapshot(imported.manifestPath)
    expect(snapshot.cases[0]!.roots[0]!.root.locationState).toBe("location-unresolved")
    expect(snapshot.cases[0]!.roots[0]!.diagnostic).toBe("location-outside-fixed-source")
  } finally { await rm(root, { recursive: true, force: true }) }
})
