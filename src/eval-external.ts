import { tmpdir } from "node:os"
import { boundCoverageForPublication } from "./pr-review"
import { checkCitationSourceBytes } from "./phase-validation"
import type { ReviewRun } from "./review"
import { aggregateDiagnostics } from "./eval-trace"
import { z } from "zod"
import { constants } from "node:fs"
import { open, mkdir, mkdtemp, readFile, writeFile, rename, rm, lstat, realpath } from "node:fs/promises"
import { dirname, join, resolve, relative } from "node:path"
import { gunzipSync } from "node:zlib"
import { createHash } from "node:crypto"
import { canonicalJson, hashJson, hashText } from "./canonical-json"
import { digestSchema, gitShaSchema, repositoryNameSchema } from "./identity"
import { relativePathSchema, splitLines } from "./contracts"
import { redactFloor } from "./redact"
import { parseGitChanges } from "./context"
import { hardenedGitEnvironment, gitHardening } from "./git-blobs"
import { rootSchema, normalizedCaseSchema, observationSchema, type FrozenBatch, type Observation, type Arm, type Occurrence, evaluationMetricsExportSchema } from "./eval-contracts"
import { sealEvaluation, applicable, unavailable, rational } from "./eval-metrics"
import { DATASET_PINS, SOURCE_RECEIPTS, DATASET_CASE_PINS, datasetPinSchema, authenticateDataset, authenticateProjection, sourceMaterialSchema, EXTERNAL_MAPPING_POLICY } from "./eval-external-pins"
import { locatorSchema, matchDisplayedLocators, attributeSuppressedLocators, LOCATOR_VERSION, type LocatedItem, type Locator } from "./eval-locator"

export const externalLimits = Object.freeze({ compressedBytes: 32 * 1024 * 1024, expandedBytes: 128 * 1024 * 1024, fileBytes: 2 * 1024 * 1024, files: 10_000, datasetBytes: 128 * 1024 * 1024, totalArchiveBytes: 512 * 1024 * 1024, cases: 1000 })
const sourceSchema = z.enum(["swr-bench", "aacr-bench-v2"])
const fileRefSchema = z.strictObject({ path: relativePathSchema, sha256: digestSchema, bytes: z.int().positive().max(externalLimits.datasetBytes) })
const licenseSchema = z.strictObject({ spdxId: z.string().min(1), text: z.string().min(1).max(100_000) })
const pairFields = { repository: repositoryNameSchema, baseSha: gitShaSchema, headSha: gitShaSchema, license: licenseSchema }
const pairSchema = z.discriminatedUnion("topology", [
  z.strictObject({ ...pairFields, topology: z.literal("ancestral"), originalMergeBase: gitShaSchema, before: fileRefSchema, after: fileRefSchema }),
  z.strictObject({ ...pairFields, topology: z.literal("diverged"), originalMergeBase: gitShaSchema, before: fileRefSchema, mergeBase: fileRefSchema, after: fileRefSchema })
]).refine(p => p.topology === "ancestral" ? p.originalMergeBase === p.baseSha : p.originalMergeBase !== p.baseSha && p.originalMergeBase !== p.headSha, "inconsistent merge-base topology")
export const repositoryPairsSchema = z.strictObject({ schemaVersion: z.literal(2), pairs: z.array(pairSchema).max(1000) })
const descriptorFields = { schemaVersion: z.literal(2), source: sourceSchema, license: licenseSchema, dataset: fileRefSchema, pairs: z.array(pairSchema).max(1000), selectedCaseIds: z.array(digestSchema).min(1).max(1000).optional(), tolerantDistance: z.int().min(0).max(100).default(3) }
export const externalImportSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...descriptorFields, kind: z.literal("official"), upstream: z.enum(["ZZR0/SWRench", "Alibaba-Aone/aacr-bench"]), revision: gitShaSchema }),
  z.strictObject({ ...descriptorFields, kind: z.literal("local-unverified") })
])
export const externalProvenanceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("official-authenticated"), datasetPinDigest: digestSchema, sourceReceiptDigests: z.array(digestSchema).min(1).max(1000) }),
  z.strictObject({ kind: z.literal("official-dataset-only"), datasetPinDigest: digestSchema, sourceReceiptDigests: z.array(digestSchema).max(0) }),
  z.strictObject({ kind: z.literal("local-unverified") })
])
const externalRootSchema = z.strictObject({ root: rootSchema, locations: z.array(locatorSchema), diagnostic: z.string().nullable(), mappingMethod: z.enum(["aacr-range", "explicit-hunk", "exact-fragment"]).nullable() })
const caseFields = {
  caseId: digestSchema, familyId: z.string().min(1).max(1000).regex(/^[^\u0000-\u001f\u007f]+$/u), leakageGroup: repositoryNameSchema, repository: repositoryNameSchema,
  originalBase: gitShaSchema, originalHead: gitShaSchema, caseKind: z.enum(["defect", "clean"]),
  roots: z.array(externalRootSchema).max(512), material: sourceMaterialSchema.nullable()
}
const readyFields = { kind: z.literal("ready"), baseSha: gitShaSchema, headSha: gitShaSchema, mergeBaseSha: gitShaSchema }
const failedPreparationSchema = z.strictObject({ kind: z.literal("failed"), reason: z.string().min(1).max(200).regex(/^[a-z0-9-]+$/u) })
const externalProjectionBodySchema = z.strictObject({ ...caseFields, preparation: z.discriminatedUnion("kind", [z.strictObject(readyFields), failedPreparationSchema]) })
const validProjection = (c: z.infer<typeof externalProjectionBodySchema>) =>
  (c.caseKind === "clean" ? c.roots.length === 0 : c.roots.length > 0) &&
  new Set(c.roots.map(r => r.root.rootId)).size === c.roots.length &&
  c.roots.every(r => r.root.locationState === "resolved" ? r.locations.length > 0 && r.diagnostic === null && r.mappingMethod !== null : r.locations.length === 0 && r.diagnostic !== null && r.mappingMethod === null) &&
  (c.preparation.kind === "failed" || c.material !== null && (c.material.topology === "ancestral" ? c.material.originalMergeBase === c.originalBase && c.preparation.mergeBaseSha === c.preparation.baseSha : c.material.originalMergeBase !== c.originalBase && c.material.originalMergeBase !== c.originalHead && c.preparation.mergeBaseSha !== c.preparation.baseSha && c.preparation.mergeBaseSha !== c.preparation.headSha))
export const externalProjectionSchema = externalProjectionBodySchema.refine(validProjection, "invalid external projection")
export const externalCaseSchema = z.strictObject({ ...caseFields, preparation: z.discriminatedUnion("kind", [
  z.strictObject({ ...readyFields, before: fileRefSchema, after: fileRefSchema, mergeBase: fileRefSchema, license: licenseSchema }), failedPreparationSchema
]) }).refine(c => validProjection(c) && (c.preparation.kind === "failed" || c.material !== null && c.preparation.before.sha256 === c.material.archives.base && c.preparation.after.sha256 === c.material.archives.head && c.preparation.mergeBase.sha256 === c.material.archives.mergeBase && c.preparation.license.spdxId === c.material.licenseSpdx && hashText(c.preparation.license.text) === c.material.licenseSha256), "invalid external roots or material commitments")
export const externalLimitSchema = z.strictObject({
  compressedBytes: z.int().positive().max(externalLimits.compressedBytes), expandedBytes: z.int().positive().max(externalLimits.expandedBytes), fileBytes: z.int().positive().max(externalLimits.fileBytes), files: z.int().positive().max(externalLimits.files), datasetBytes: z.int().positive().max(externalLimits.datasetBytes), totalArchiveBytes: z.int().positive().max(externalLimits.totalArchiveBytes), cases: z.int().positive().max(externalLimits.cases)
}).refine(l => l.fileBytes <= l.expandedBytes && l.compressedBytes <= l.totalArchiveBytes, "inconsistent external limits")
const snapshotFields = {
  externalSnapshotSchema: z.literal(2), source: sourceSchema, provenance: externalProvenanceSchema, licenseSha256: digestSchema,
  datasetDigest: digestSchema, datasetBytes: z.int().positive(), importDigest: digestSchema,
  population: z.strictObject({ cases: z.int().positive(), roots: z.int().nonnegative() }),
  limits: externalLimitSchema, matcherVersion: z.literal(LOCATOR_VERSION), mappingPolicy: z.literal(EXTERNAL_MAPPING_POLICY), tolerantDistance: z.int().min(0).max(100)
}
const snapshotBodySchema = z.strictObject({ ...snapshotFields, cases: z.array(externalCaseSchema).min(1).max(externalLimits.cases) })
export const externalSnapshotSchema = snapshotBodySchema.extend({ digest: digestSchema })
  .refine(({ digest, ...body }) => digest === hashJson(body), "external snapshot digest mismatch")
  .refine(v => new Set(v.cases.map(c => c.caseId)).size === v.cases.length && v.cases.length <= v.limits.cases && v.datasetBytes <= v.limits.datasetBytes && v.population.cases >= v.cases.length, "external size or duplicate case")
export type ExternalSnapshot = z.infer<typeof externalSnapshotSchema>
export type ExternalSnapshotCase = z.infer<typeof externalCaseSchema>
type ExternalCase = ExternalSnapshotCase
export function externalDatasetDefinition(entry: z.infer<typeof externalProjectionSchema>) {
  const { preparation: _preparation, material: _material, ...definition } = entry
  return definition
}
export function externalCaseProjection(entry: z.infer<typeof externalProjectionSchema> | ExternalCase) {
  const preparation = entry.preparation.kind === "ready" ? { kind: entry.preparation.kind, baseSha: entry.preparation.baseSha, headSha: entry.preparation.headSha, mergeBaseSha: entry.preparation.mergeBaseSha } : entry.preparation
  return externalProjectionSchema.parse({ ...entry, preparation })
}
export function validateExternalProvenance(snapshot: Pick<ExternalSnapshot, "source" | "provenance" | "datasetDigest" | "licenseSha256" | "datasetBytes" | "population"> & { cases: readonly z.infer<typeof externalProjectionSchema>[] } | ExternalReplayBundle) {
  const provenance = snapshot.provenance
  if (provenance.kind === "local-unverified") return
  const pin = DATASET_PINS.find(p => p.source === snapshot.source && hashJson(p) === provenance.datasetPinDigest)
  if (!pin || pin.sha256 !== snapshot.datasetDigest || pin.licenseSha256 !== snapshot.licenseSha256 || pin.bytes !== snapshot.datasetBytes || pin.cases !== snapshot.population.cases || pin.roots !== snapshot.population.roots) throw new Error("external dataset pin commitment mismatch")
  const receiptDigests: z.infer<typeof digestSchema>[] = []
  for (const entry of snapshot.cases) {
    if (entry.preparation.kind === "ready") {
      const authenticated = authenticateProjection({ datasetPinDigest: hashJson(pin), caseId: entry.caseId, projectionDigest: hashJson(externalCaseProjection(entry)) })
      receiptDigests.push(authenticated.digest)
    } else {
      if (entry.material !== null || entry.roots.some(r => r.root.locationState === "resolved")) throw new Error("unavailable source cannot claim validated material")
      const definition = DATASET_CASE_PINS.find(p => p.source === snapshot.source && p.caseId === entry.caseId)
      if (!definition || definition.digest !== hashJson(externalDatasetDefinition(entry))) throw new Error("unavailable external case contradicts pinned dataset projection")
    }
  }
  if (provenance.kind === "official-dataset-only" && receiptDigests.length || new Set(provenance.sourceReceiptDigests).size !== provenance.sourceReceiptDigests.length || provenance.sourceReceiptDigests.some(d => !SOURCE_RECEIPTS.some(r => r.datasetPinDigest === hashJson(pin) && hashJson(r) === d)) || receiptDigests.some(d => !provenance.sourceReceiptDigests.includes(d))) throw new Error("external source receipt commitments mismatch")
}
const sha256 = (bytes: Uint8Array) => digestSchema.parse(createHash("sha256").update(bytes).digest("hex"))

async function boundedFile(path: string, maxBytes: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("input is not a bounded regular file")
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Error("input size changed during read")
    return bytes.subarray(0, offset)
  } finally { await file.close() }
}
async function readReference(parent: string, ref: z.infer<typeof fileRefSchema>, maximum: number) {
  const realParent = await realpath(parent), path = resolve(realParent, ref.path), resolved = await realpath(path)
  if (relative(realParent, resolved).split(/[\\/]/u).includes("..") || resolved !== path) throw new Error("input reference escapes its regular source directory")
  const bytes = await boundedFile(path, maximum)
  if (bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256) throw new Error("input checksum mismatch")
  return bytes
}
const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes)

// Admit the complete archive before writing any entry. Git metadata is never opened.
export function admitSourceArchive(compressed: Uint8Array, recordedLimits: z.infer<typeof externalLimitSchema> = externalLimits, expectedRevision?: string): Map<string, Uint8Array> {
  const limits = externalLimitSchema.parse(recordedLimits)
  if (compressed.length > limits.compressedBytes) throw new Error("compressed archive exceeds limit")
  const bytes = compressed[0] === 31 && compressed[1] === 139 ? gunzipSync(compressed, { maxOutputLength: limits.expandedBytes }) : compressed
  if (bytes.length > limits.expandedBytes || bytes.length % 512) throw new Error("invalid or oversized tar archive")
  const files = new Map<string, Uint8Array>(), seen = new Set<string>()
  let offset = 0, entries = 0, end = false
  const text = (header: Uint8Array, start: number, length: number) => utf8(header.subarray(start, start + length)).split("\0")[0]!
  const octal = (header: Uint8Array, start: number, length: number) => {
    const value = text(header, start, length).trim()
    if (!/^[0-7]+$/u.test(value)) throw new Error("invalid tar numeric field")
    return parseInt(value, 8)
  }
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512)
    if (header.every(b => b === 0)) { end = true; break }
    if (++entries > limits.files) throw new Error("archive entry count exceeds limit")
    const checksum = [...header].reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 32 : b), 0)
    if (checksum !== octal(header, 148, 8)) throw new Error("invalid tar checksum")
    const type = header[156] ?? 0, size = octal(header, 124, 12)
    if (type === 103) {
      const payload = utf8(bytes.subarray(offset + 512, offset + 512 + size))
      if (size > 256 || !/^52 comment=[0-9a-f]{40}\n$/u.test(payload)) throw new Error("unsupported global archive metadata")
      if (expectedRevision && payload !== `52 comment=${expectedRevision}\n`) throw new Error("archive revision metadata mismatch")
      offset += 512 + Math.ceil(size / 512) * 512
      continue
    }
    if (![0, 48, 53].includes(type)) throw new Error("archive links, devices, and extension entries are forbidden")
    const prefix = text(header, 345, 155), name = text(header, 0, 100)
    const path = relativePathSchema.parse(`${prefix ? `${prefix}/` : ""}${name}`.replace(/\/$/u, ""))
    if (seen.has(path)) throw new Error("duplicate archive entry")
    seen.add(path)
    if (size > limits.fileBytes || offset + 512 + size > bytes.length) throw new Error("archive file exceeds limit or is truncated")
    if (type === 53 && size !== 0) throw new Error("directory with payload")
    const parts = path.split("/"), gitIndex = parts.indexOf(".git")
    if (gitIndex >= 0 && gitIndex === parts.length - 1 && type !== 53) throw new Error("archive .git file is forbidden")
    if (type !== 53 && gitIndex < 0) files.set(path, bytes.slice(offset + 512, offset + 512 + size))
    offset += 512 + Math.ceil(size / 512) * 512
  }
  if (!end || bytes.subarray(offset).some(b => b !== 0)) throw new Error("tar archive lacks a clean terminator")
  for (const path of files.keys()) for (const parent of path.split("/").slice(0, -1).reduce<string[]>((a, part) => [...a, a.length ? `${a[a.length - 1]}/${part}` : part], [])) if (files.has(parent)) throw new Error("archive file/directory collision")
  return files
}

export function externalGitEnvironment(): Record<string, string> {
  return { ...hardenedGitEnvironment(), GIT_CONFIG_SYSTEM: "/dev/null", GIT_PROTOCOL_FROM_USER: "0", GIT_AUTHOR_NAME: "External snapshot", GIT_AUTHOR_EMAIL: "external@example.invalid", GIT_COMMITTER_NAME: "External snapshot", GIT_COMMITTER_EMAIL: "external@example.invalid", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" }
}
function stripArchiveRoot(files: Map<string, Uint8Array>): Map<string, Uint8Array> {
  const first = new Set([...files.keys()].map(path => path.split("/")[0]!))
  if (first.size !== 1) return files
  const root = [...first][0]!
  const stripped = new Map<string, Uint8Array>()
  for (const [path, bytes] of files) {
    const name = path.slice(root.length + 1)
    if (name.length) stripped.set(name, bytes)
  }
  return stripped
}
function gitSupportsFsmonitorSetting() {
  const version = Bun.spawnSync(["git", "--version"], { env: externalGitEnvironment(), stdout: "pipe", stderr: "pipe", timeout: 5000 })
  const match = /git version (\d+)\.(\d+)/u.exec(utf8(version.stdout))
  if (!match) throw new Error("cannot identify Git version")
  return Number(match[1]) > 2 || Number(match[1]) === 2 && Number(match[2]) >= 36
}
export async function reconstructExternalRepository(directory: string, before: Map<string, Uint8Array>, after: Map<string, Uint8Array>, mergeBase?: Map<string, Uint8Array>) {
  await mkdir(directory, { mode: 0o700 })
  const fsmonitorSetting = gitSupportsFsmonitorSetting() ? ["-c", "core.fsmonitor=false"] : []
  const git = (args: string[], stdin?: Uint8Array, trim = true) => {
    const result = Bun.spawnSync(["git", "--no-replace-objects", ...gitHardening, ...fsmonitorSetting, "-C", directory, ...args], { env: externalGitEnvironment(), stdin, stdout: "pipe", stderr: "pipe", timeout: 20_000, maxBuffer: externalLimits.expandedBytes })
    if (result.exitCode !== 0) throw new Error("external snapshot Git operation failed")
    return trim ? utf8(result.stdout).trim() : utf8(result.stdout)
  }
  git(["init", "--quiet", "--template=", "--initial-branch=main"])
  const tree = (files: Map<string, Uint8Array>) => {
    const nodes = new Map<string, { files: [string, string][]; dirs: Set<string> }>()
    nodes.set("", { files: [], dirs: new Set() })
    for (const [path, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : 1)) {
      relativePathSchema.parse(path)
      if (path.split("/").includes(".git")) throw new Error("Git metadata in admitted source")
      const parts = path.split("/"), name = parts.pop()!, parent = parts.join("/")
      for (let i = 0; i <= parts.length; i++) {
        const key = parts.slice(0, i).join("/")
        if (!nodes.has(key)) nodes.set(key, { files: [], dirs: new Set() })
        if (i) nodes.get(parts.slice(0, i - 1).join("/"))!.dirs.add(parts[i - 1]!)
      }
      nodes.get(parent)!.files.push([name, git(["hash-object", "-w", "--stdin", "--no-filters"], bytes)])
    }
    const build = (path: string): string => {
      const node = nodes.get(path)!
      const entries = [...node.files.map(([name, oid]) => `100644 blob ${oid}\t${name}\0`), ...[...node.dirs].sort().map(name => `040000 tree ${build(path ? `${path}/${name}` : name)}\t${name}\0`)]
      return git(["mktree", "-z"], Buffer.from(entries.join("")))
    }
    return build("")
  }
  const mergeBaseSha = mergeBase ? gitShaSchema.parse(git(["commit-tree", tree(mergeBase), "-m", "Fixed source merge base"])) : null
  const baseSha = gitShaSchema.parse(git(["commit-tree", tree(before), ...(mergeBaseSha ? ["-p", mergeBaseSha] : []), "-m", "Fixed source base"]))
  const headSha = gitShaSchema.parse(git(["commit-tree", tree(after), "-p", mergeBaseSha ?? baseSha, "-m", "Fixed source head"]))
  git(["update-ref", "refs/heads/main", headSha])
  const actualMergeBase = gitShaSchema.parse(git(["merge-base", baseSha, headSha]))
  if (actualMergeBase !== (mergeBaseSha ?? baseSha)) throw new Error("synthetic merge-base mismatch")
  const diffArgs = ["diff", "-M", "--no-ext-diff", "--no-textconv", "--no-color"]
  const changes = parseGitChanges(Buffer.from(git([...diffArgs, "--name-status", "-z", actualMergeBase, headSha, "--"], undefined, false)))
  const patches = changes.map(change => {
    const paths = [change.oldPath, change.newPath].flatMap(p => p === undefined ? [] : [`:(literal)${relativePathSchema.parse(p)}`])
    return { change, diff: git([...diffArgs, "--unified=3", actualMergeBase, headSha, "--", ...paths], undefined, false), exactDiff: git([...diffArgs, "--unified=0", actualMergeBase, headSha, "--", ...paths], undefined, false) }
  })
  const fixed = patches.flatMap(({ change, exactDiff }) => [...exactDiff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)].flatMap(h => {
    const oldCount = Number(h[2] ?? 1), newCount = Number(h[4] ?? 1)
    return [...(oldCount && change.oldPath ? [{ side: "merge-base" as const, path: change.oldPath, startLine: Number(h[1]), endLine: Number(h[1]) + oldCount - 1 }] : []), ...(newCount && change.newPath ? [{ side: "head" as const, path: change.newPath, startLine: Number(h[3]), endLine: Number(h[3]) + newCount - 1 }] : [])]
  }))
  const changedLines = fixed.reduce((n, l) => n + l.endLine - l.startLine + 1, 0)
  return { baseSha, headSha, mergeBaseSha: actualMergeBase, diff: patches.map(p => p.diff).join(""), fixed, changedFiles: changes.length, changedLines }

}

const swrSchema = z.object({ repo: repositoryNameSchema, instance_id: z.string().min(1), base_commit: gitShaSchema, change_introduced: z.boolean(), pr_commits: z.array(z.object({ sha: gitShaSchema })).min(1), changes: z.array(z.object({ change_introducing: z.object({ code_snippet: z.string() }).optional() })) })
const aacrSchema = z.object({ pr_url: z.string().regex(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/u), pr_source_commit: gitShaSchema, pr_target_commit: gitShaSchema, label: z.number(), side: z.string(), path: z.string(), from_line: z.number(), to_line: z.number() })
export function snippetLocations(snippet: string): Locator[] {
  let path: string | null = null
  const locations: Locator[] = []
  for (const line of snippet.split("\n")) {
    if (path === null && !line.startsWith("@@") && /^[A-Za-z0-9_.-][A-Za-z0-9_./-]*$/u.test(line.trim())) {
      const parsed = relativePathSchema.safeParse(line.trim())
      if (parsed.success) path = parsed.data
    }
    if (line.startsWith("+++ b/")) path = relativePathSchema.parse(line.slice(6))
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line)
    if (path && hunk) {
      const count = Number(hunk[2] ?? 1)
      if (count > 0) locations.push(locatorSchema.parse({ side: "head", path, startLine: Number(hunk[1]), endLine: Number(hunk[1]) + count - 1 }))
    }
  }
  return locations
}
function frozenRoot(id: string, locations: Locator[], diagnostic: string | null, mappingMethod: z.infer<typeof externalRootSchema>["mappingMethod"] = null) {
  return externalRootSchema.parse({ root: { rootId: id, locationState: locations.length ? "resolved" : "location-unresolved", severity: "unknown", businessRule: "External annotated location", trigger: "External annotated location", rootCause: "Locator proxy annotation", consequence: "Not semantically adjudicated", paths: [...new Set(locations.map(l => l.path))] }, locations, diagnostic, mappingMethod })
}
export function parseExternalRecords(source: ExternalSnapshot["source"], bytes: Uint8Array): ExternalCase[] {
  const text = utf8(bytes), raw: unknown = text.trimStart().startsWith("[") ? JSON.parse(text) : text.trim().split("\n").map(line => JSON.parse(line))
  const rows = z.array(z.unknown()).min(1).max(10_000).parse(raw)
  if (source === "swr-bench") return rows.map(value => {
    const row = swrSchema.parse(value), head = row.pr_commits[row.pr_commits.length - 1]!.sha
    const caseId = hashJson([source, row.repo, row.instance_id, row.base_commit, head])
    const roots = row.change_introduced ? row.changes.map((change, i) => frozenRoot(hashJson([caseId, i]), [], change.change_introducing ? "mapping-awaits-fixed-diff" : "missing-introducing-snippet")) : []
    if (row.change_introduced && !roots.length) roots.push(frozenRoot(hashJson([caseId, "missing-root"]), [], "missing-change-annotation"))
    const consistent = row.change_introduced === (row.changes.length > 0) && row.changes.every(c => c.change_introducing !== undefined)
    return externalCaseSchema.parse({ caseId, familyId: row.instance_id, leakageGroup: row.repo, repository: row.repo, originalBase: row.base_commit, originalHead: head, caseKind: row.change_introduced ? "defect" : "clean", roots, material: null, preparation: { kind: "failed", reason: consistent ? "missing-source-pair" : "inconsistent-or-incomplete-label" } })
  })
  const grouped = new Map<string, ExternalCase>()
  for (const value of rows) {
    const row = aacrSchema.parse(value), repository = repositoryNameSchema.parse(row.pr_url.split("/").slice(3, 5).join("/"))
    const caseId = hashJson([source, row.pr_url, row.pr_source_commit, row.pr_target_commit])
    let current = grouped.get(caseId)
    if (!current) {
      current = { caseId, familyId: row.pr_url, leakageGroup: repository, repository, originalBase: row.pr_source_commit, originalHead: row.pr_target_commit, caseKind: "defect", roots: [], material: null, preparation: { kind: "failed", reason: "missing-source-pair" } }
      grouped.set(caseId, current)
    }
    const location = locatorSchema.safeParse({ side: "head", path: row.path, startLine: row.from_line, endLine: row.to_line })
    const accepted = row.label === 1 && row.side === "right"
    const id = hashJson([caseId, hashJson(value)])
    if (current.roots.some(r => r.root.rootId === id)) throw new Error("duplicate external annotation")
    current.roots.push(frozenRoot(id, [], !accepted ? "unsupported-label-or-side" : location.success ? "mapping-awaits-fixed-source" : "invalid-location"))
    if (!accepted) current.preparation = { kind: "failed", reason: "unsupported-label-or-side" }
  }
  return [...grouped.values()].map(v => externalCaseSchema.parse(v))
}

export function canonicalSourceTree(files: ReadonlyMap<string, Uint8Array>) {
  return hashJson([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes) })))
}
function supportsFixed(location: Locator, fixed: readonly Locator[]) {
  return fixed.some(f => f.side === location.side && f.path === location.path && f.startLine <= location.endLine && location.startLine <= f.endLine)
}
export function resolveAacrRange(input: { location: unknown; head: ReadonlyMap<string, Uint8Array>; fixed: readonly Locator[] }): { locations: Locator[]; diagnostic: string | null } {
  const parsed = locatorSchema.safeParse(input.location)
  if (!parsed.success || parsed.data.side !== "head") return { locations: [], diagnostic: "invalid-location" }
  const location = parsed.data, file = input.head.get(location.path)
  if (!file) return { locations: [], diagnostic: "missing-fixed-source" }
  try {
    const lines = splitLines(utf8(file))
    if (location.endLine > lines.length || !lines.slice(location.startLine - 1, location.endLine).some(l => l.trim().length)) return { locations: [], diagnostic: "location-outside-fixed-source" }
    if (!supportsFixed(location, input.fixed)) return { locations: [], diagnostic: "snippet-not-in-fixed-pr-diff" }
    return { locations: [location], diagnostic: null }
  } catch { return { locations: [], diagnostic: "location-outside-fixed-source" } }
}
export function resolveSwrSnippet(input: { snippet: string | null; before: ReadonlyMap<string, Uint8Array>; head: ReadonlyMap<string, Uint8Array>; fixed: readonly Locator[]; budget?: { remaining: number } }) {
  const fail = (diagnostic: string) => ({ locations: [] as Locator[], diagnostic, mappingMethod: null })
  if (!input.snippet?.trim()) return fail("missing-introducing-snippet")
  if (Buffer.byteLength(input.snippet) > 128 * 1024) return fail("mapping-budget-exhausted")
  let lines = splitLines(input.snippet.replace(/\r\n?/gu, "\n"))
  if (/^\s*```[^`]*$/u.test(lines[0] ?? "") && /^\s*```\s*$/u.test(lines.at(-1) ?? "")) lines = lines.slice(1, -1)
  let path: string | null = null, explicit = false
  const sections: { path: string | null; lines: string[]; headStart: number | null; oldStart: number | null; header?: string }[] = []
  let section: { path: string | null; lines: string[]; headStart: number | null; oldStart: number | null; header?: string } = { path, lines: [] as string[], headStart: null as number | null, oldStart: null as number | null }
  const flush = () => { if (section.lines.length || section.headStart !== null) sections.push(section); section = { path, lines: [], headStart: null, oldStart: null } }
  for (const line of lines) {
    if (line.startsWith("diff --git ")) { flush(); path = null; section.path = null; continue }
    if (line.startsWith("--- ")) {
      flush()
      const oldPath = relativePathSchema.safeParse(line.slice(4).replace(/^a\//u, ""))
      path = oldPath.success ? oldPath.data : null
      section.path = path
      explicit = true
      continue
    }
    if (/^index [0-9a-f]/u.test(line) || /^```/u.test(line)) continue
    const heading = /^(?:path:\s*|\+\+\+ b\/)(.+?)\s*$/iu.exec(line)
    const pathLine = line.replace(/:$/u, "")
    const pathShape = /^[\w.-]+(?:\/[\w.@+-]+)+:?$/u.test(line) || /^[\w@+-]+\.[\w.-]+:?$/u.test(line) && (input.head.has(pathLine) || input.before.has(pathLine))
    const standalone = !line.startsWith(" ") && pathShape ? pathLine : null
    if (heading || standalone) {
      const parsed = relativePathSchema.safeParse((heading?.[1] ?? standalone)?.replace(/:$/u, ""))
      flush(); path = parsed.success ? parsed.data : null; section.path = path; explicit = true; continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line)
    if (hunk) { flush(); section.headStart = Number(hunk[2]); section.oldStart = Number(hunk[1]); section.header = line; explicit = true; continue }
    section.lines.push(line)
  }
  flush()
  if (!sections.length) return fail("unsupported-snippet-format")
  let work = 0
  const locations: Locator[] = []
  for (const section of sections) {
    const diffBody = section.headStart !== null || section.lines.some(l => l.startsWith("+") || l.startsWith("-"))
    const additions = section.lines.some(l => l.startsWith("+")), deletions = section.lines.some(l => l.startsWith("-"))
    const side = deletions && !additions ? "merge-base" as const : "head" as const
    const fragment = diffBody ? section.lines.filter(l => !l.startsWith(side === "head" ? "-" : "+") && l !== "\\ No newline at end of file").map(l => /^[ +-]/u.test(l) ? l.slice(1) : l) : section.lines
    if (!fragment.some(l => l.trim())) {
      if (section.headStart !== null && section.path) {
        const hunk = snippetLocations(`${section.path}\n${section.header ?? ""}`)[0]
        if (hunk && supportsFixed(hunk, input.fixed) && resolveAacrRange({ location: hunk, head: input.head, fixed: input.fixed }).locations.length) locations.push(hunk)
        else return fail("snippet-not-in-fixed-pr-diff")
        continue
      }
      return fail("unsupported-snippet-format")
    }
    const source = side === "head" ? input.head : input.before
    const paths = [...new Set(input.fixed.filter(f => f.side === side && (!section.path || f.path === section.path)).map(f => f.path))].sort()
    if (!paths.length) return fail(section.path && !source.has(section.path) ? "missing-fixed-source" : "snippet-not-in-fixed-pr-diff")
    const matches: Locator[] = []
    for (const candidatePath of paths) {
      const bytes = source.get(candidatePath)
      if (!bytes) continue
      let sourceLines: string[]
      try { sourceLines = splitLines(utf8(bytes)) } catch { continue }
      for (let i = 0; i + fragment.length <= sourceLines.length; i++) {
        if (input.budget) input.budget.remaining -= fragment.length
        if ((work += fragment.length) > 2_000_000 || input.budget && input.budget.remaining < 0) return fail("mapping-budget-exhausted")
        if (fragment.every((line, j) => sourceLines[i + j] === line)) {
          const location: Locator = { side, path: candidatePath, startLine: i + 1, endLine: i + fragment.length }
          if (supportsFixed(location, input.fixed)) matches.push(location)
        }
      }
    }
    if (matches.length > 1) return fail("ambiguous-snippet")
    if (!matches.length) return fail("snippet-not-in-fixed-pr-diff")
    locations.push(matches[0]!)
  }
  if (locations.length > 512) return fail("mapping-budget-exhausted")
  return { locations, diagnostic: null, mappingMethod: explicit ? "explicit-hunk" as const : "exact-fragment" as const }
}

export async function importExternalSnapshot(input: { source: string; input: string; repos?: string; out: string }) {
  const descriptorPath = resolve(input.input), descriptorBytes = await boundedFile(descriptorPath, 1024 * 1024)
  const descriptor = externalImportSchema.parse(JSON.parse(utf8(descriptorBytes)))
  if (descriptor.source !== input.source) throw new Error("external source mismatch")
  const out = resolve(input.out)
  if (await lstat(out).then(() => true, e => { if (e.code === "ENOENT") return false; throw e })) throw new Error("import output must be new")
  if (!(await lstat(dirname(out))).isDirectory()) throw new Error("import output parent must exist")
  const bytes = await readReference(dirname(descriptorPath), descriptor.dataset, externalLimits.datasetBytes)
  const pin = descriptor.kind === "official" ? authenticateDataset({ source: descriptor.source, revision: descriptor.revision, bytes: bytes.length, sha256: sha256(bytes), licenseSpdx: descriptor.license.spdxId, licenseSha256: hashText(descriptor.license.text) }) : null
  if (pin && descriptor.kind === "official" && pin.repository !== descriptor.upstream) throw new Error("upstream authority mismatch")
  const populationCases = parseExternalRecords(descriptor.source, bytes)
  const population = { cases: populationCases.length, roots: populationCases.reduce((n, c) => n + c.roots.length, 0) }
  if (pin && (pin.cases !== population.cases || pin.roots !== population.roots)) throw new Error("pinned population mismatch")
  const selectedIds = descriptor.selectedCaseIds
  if (selectedIds && (new Set(selectedIds).size !== selectedIds.length || selectedIds.some(id => !populationCases.some(c => c.caseId === id)))) throw new Error("invalid selected case identities")
  const cases = populationCases.filter(c => !selectedIds || selectedIds.includes(c.caseId))
  if (!cases.length || cases.length > externalLimits.cases || new Set(cases.map(c => c.caseId)).size !== cases.length) throw new Error("external case limit or duplicate case")
  const pairPath = input.repos ? resolve(input.repos) : descriptorPath
  const pairs = input.repos ? repositoryPairsSchema.parse(JSON.parse(utf8(await boundedFile(pairPath, 1024 * 1024)))).pairs : descriptor.pairs
  if (new Set(pairs.map(p => canonicalJson([p.repository, p.baseSha, p.headSha]))).size !== pairs.length) throw new Error("duplicate source pair")
  const rawRows: unknown[] = utf8(bytes).trimStart().startsWith("[") ? z.array(z.unknown()).parse(JSON.parse(utf8(bytes))) : utf8(bytes).trim().split("\n").map(l => JSON.parse(l))
  const swrByFamily = descriptor.source === "swr-bench" ? new Map(rawRows.map(r => { const row = swrSchema.parse(r); return [row.instance_id, row] as const })) : null
  const aacrByCase = descriptor.source === "aacr-bench-v2" ? rawRows.reduce<Map<string, { value: unknown; row: z.infer<typeof aacrSchema> }[]>>((map, value) => {
    const row = aacrSchema.parse(value)
    const key = canonicalJson([row.pr_url, row.pr_source_commit, row.pr_target_commit])
    const list = map.get(key) ?? []
    list.push({ value, row })
    map.set(key, list)
    return map
  }, new Map()) : null
  await mkdir(out, { mode: 0o700 })
  try {
    const seenArchiveDigests = new Set<string>(), receipts: string[] = []
    let admittedArchiveBytes = 0
    const mappingBudget = { remaining: 32_000_000 }
    for (const entry of cases) {
      const pair = pairs.find(p => p.repository === entry.repository && p.baseSha === entry.originalBase && p.headSha === entry.originalHead)
      if (!pair || entry.roots.some(r => r.diagnostic === "unsupported-label-or-side") || entry.preparation.kind === "failed" && entry.preparation.reason === "inconsistent-or-incomplete-label") continue
      const receipt = pin ? SOURCE_RECEIPTS.find(r => r.datasetPinDigest === hashJson(pin) && r.caseId === entry.caseId) : null
      if (pin && !receipt) { entry.preparation = { kind: "failed", reason: "merge-base-unavailable" }; continue }
      const refs = { base: pair.before, mergeBase: pair.topology === "ancestral" ? pair.before : pair.mergeBase, head: pair.after }
      if (receipt && (receipt.originalBase !== entry.originalBase || receipt.originalHead !== entry.originalHead || receipt.material.originalMergeBase !== pair.originalMergeBase || receipt.material.topology !== pair.topology || (["base", "mergeBase", "head"] as const).some(role => receipt.material.archives[role] !== refs[role].sha256))) throw new Error("source pair contradicts approved receipt")
      const admitted = new Map<string, Map<string, Uint8Array>>()
      let missing = false
      for (const [role, ref] of Object.entries(refs)) {
        let archive: Uint8Array
        try { archive = await readReference(dirname(pairPath), ref, externalLimits.compressedBytes) } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") { missing = true; break }
          throw error
        }
        if (!seenArchiveDigests.has(ref.sha256)) {
          admittedArchiveBytes += archive.length
          if (admittedArchiveBytes > externalLimits.totalArchiveBytes) throw new Error("source archives exceed aggregate import byte limit")
          seenArchiveDigests.add(ref.sha256)
          await writeFile(join(out, `${ref.sha256}.tar`), archive, { flag: "wx", mode: 0o600 })
        }
        const revision = role === "base" ? entry.originalBase : role === "head" ? entry.originalHead : pair.originalMergeBase
        admitted.set(role, stripArchiveRoot(admitSourceArchive(archive, externalLimits, revision)))
      }
      if (missing) { entry.preparation = { kind: "failed", reason: "missing-source-archive" }; continue }
      const before = admitted.get("base")!, mergeBase = admitted.get("mergeBase")!, after = admitted.get("head")!
      const licenseFiles = [...before, ...after].filter(([path]) => /(?:^|\/)(?:LICENSE|LICENCE|COPYING)(?:\.[^/]*)?$/iu.test(path))
      if (!licenseFiles.some(([, body]) => { try { return utf8(body) === pair.license.text } catch { return false } })) throw new Error("declared repository license does not match a source archive license file")
      const temporary = join(out, `.repository-${entry.caseId}`)
      try {
        const prepared = await reconstructExternalRepository(temporary, before, after, pair.topology === "diverged" ? mergeBase : undefined)
        if (descriptor.source === "swr-bench") {
          const row = swrByFamily!.get(entry.familyId)!
          entry.roots = row.changes.map((change, i) => {
            const mapped = resolveSwrSnippet({ snippet: change.change_introducing?.code_snippet ?? null, before: mergeBase, head: after, fixed: prepared.fixed, budget: mappingBudget })
            return frozenRoot(hashJson([entry.caseId, i]), mapped.locations, mapped.diagnostic, mapped.mappingMethod)
          })
        } else {
          const annotations = aacrByCase!.get(canonicalJson([entry.familyId, entry.originalBase, entry.originalHead])) ?? []
          entry.roots = annotations.map(({ value, row }) => {
            const mapped = resolveAacrRange({ location: { side: "head", path: row.path, startLine: row.from_line, endLine: row.to_line }, head: after, fixed: prepared.fixed })
            return frozenRoot(hashJson([entry.caseId, hashJson(value)]), mapped.locations, mapped.diagnostic, mapped.locations.length ? "aacr-range" : null)
          })
        }
        entry.material = sourceMaterialSchema.parse({ originalMergeBase: pair.originalMergeBase, topology: pair.topology, archives: Object.fromEntries(Object.entries(refs).map(([role, ref]) => [role, ref.sha256])), trees: { base: canonicalSourceTree(before), mergeBase: canonicalSourceTree(mergeBase), head: canonicalSourceTree(after) }, licenseSpdx: pair.license.spdxId, licenseSha256: hashText(pair.license.text), diffDigest: hashText(prepared.diff), changedFiles: prepared.changedFiles, changedLines: prepared.changedLines })
        const copiedRef = (ref: z.infer<typeof fileRefSchema>) => ({ path: `${ref.sha256}.tar`, sha256: ref.sha256, bytes: ref.bytes })
        entry.preparation = { kind: "ready", before: copiedRef(refs.base), after: copiedRef(refs.head), mergeBase: copiedRef(refs.mergeBase), license: pair.license, baseSha: prepared.baseSha, headSha: prepared.headSha, mergeBaseSha: prepared.mergeBaseSha }
        if (pin) receipts.push(authenticateProjection({ datasetPinDigest: hashJson(pin), caseId: entry.caseId, projectionDigest: hashJson(externalCaseProjection(entry)) }).digest)
      } finally { await rm(temporary, { recursive: true, force: true }) }
    }
    const provenance = pin ? { kind: receipts.length ? "official-authenticated" : "official-dataset-only", datasetPinDigest: hashJson(pin), sourceReceiptDigests: receipts.sort() } : { kind: "local-unverified" }
    const body = snapshotBodySchema.parse({ externalSnapshotSchema: 2, source: descriptor.source, provenance, licenseSha256: hashText(descriptor.license.text), datasetDigest: sha256(bytes), datasetBytes: bytes.length, importDigest: hashJson({ descriptor, pairs }), population, limits: externalLimits, matcherVersion: LOCATOR_VERSION, mappingPolicy: EXTERNAL_MAPPING_POLICY, tolerantDistance: descriptor.tolerantDistance, cases: cases.sort((a, b) => a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0) })
    const snapshot = externalSnapshotSchema.parse({ ...body, digest: hashJson(body) })
    validateExternalProvenance(snapshot)
    await writeFile(join(out, ".manifest.tmp"), `${canonicalJson(snapshot)}\n`, { flag: "wx", mode: 0o600 })
    await rename(join(out, ".manifest.tmp"), join(out, "manifest.json"))
    return { manifestPath: join(out, "manifest.json"), digest: snapshot.digest, source: snapshot.source, provenance: snapshot.provenance, cases: snapshot.cases.length, failed: snapshot.cases.filter(c => c.preparation.kind === "failed").length, mapping: mappingDiagnostics(snapshot) }
  } catch (error) { await rm(out, { recursive: true, force: true }); throw error }
}
export async function readExternalSnapshot(path: string) {
  const snapshot = externalSnapshotSchema.parse(JSON.parse(utf8(await boundedFile(resolve(path), externalLimits.datasetBytes))))
  validateExternalProvenance(snapshot)
  const archives = new Map<string, number>()
  for (const entry of snapshot.cases) if (entry.preparation.kind === "ready") {
    for (const ref of [entry.preparation.before, entry.preparation.after, entry.preparation.mergeBase]) {
      if (ref.bytes > snapshot.limits.compressedBytes || archives.has(ref.sha256) && archives.get(ref.sha256) !== ref.bytes) throw new Error("external archive limit or size conflict")
      archives.set(ref.sha256, ref.bytes)
    }
  }
  if ([...archives.values()].reduce((a, b) => a + b, 0) > snapshot.limits.totalArchiveBytes) throw new Error("external aggregate archive limit exceeded")
  return snapshot
}
export async function prepareExternalCase(snapshotPath: string, entry: ExternalCase, directory: string) {
  const snapshot = await readExternalSnapshot(snapshotPath)
  if (!snapshot.cases.some(c => canonicalJson(c) === canonicalJson(entry))) throw new Error("external case absent from authenticated manifest")
  if (entry.preparation.kind === "failed" || !entry.material) throw new Error(entry.preparation.kind === "failed" ? entry.preparation.reason : "missing material")
  const read = async (ref: z.infer<typeof fileRefSchema>, revision: string) => stripArchiveRoot(admitSourceArchive(await readReference(dirname(resolve(snapshotPath)), ref, Math.min(snapshot.limits.compressedBytes, externalLimits.compressedBytes)), snapshot.limits, revision))
  const before = await read(entry.preparation.before, entry.originalBase), after = await read(entry.preparation.after, entry.originalHead), mergeBase = await read(entry.preparation.mergeBase, entry.material.originalMergeBase)
  if (canonicalSourceTree(before) !== entry.material.trees.base || canonicalSourceTree(after) !== entry.material.trees.head || canonicalSourceTree(mergeBase) !== entry.material.trees.mergeBase) throw new Error("source tree receipt mismatch")
  const prepared = await reconstructExternalRepository(directory, before, after, entry.material.topology === "diverged" ? mergeBase : undefined)
  if (prepared.baseSha !== entry.preparation.baseSha || prepared.headSha !== entry.preparation.headSha || prepared.mergeBaseSha !== entry.preparation.mergeBaseSha || hashText(prepared.diff) !== entry.material.diffDigest || prepared.changedFiles !== entry.material.changedFiles || prepared.changedLines !== entry.material.changedLines) throw new Error("reconstructed snapshot identity mismatch")
  return prepared
}
export function mappingDiagnostics(snapshot: Pick<ExternalSnapshot, "population" | "cases"> | ExternalReplayBundle) {
  const roots = snapshot.cases.flatMap(c => c.roots)
  const counts = (values: string[]) => Object.fromEntries([...new Set(values)].sort().map(v => [v, values.filter(x => x === v).length]))
  return { fullPopulation: snapshot.population, selected: { cases: snapshot.cases.length, roots: roots.length, leakageGroups: new Set(snapshot.cases.map(c => c.leakageGroup)).size }, resolved: roots.filter(r => r.root.locationState === "resolved").length, unresolved: roots.filter(r => r.root.locationState !== "resolved").length, byMethod: counts(roots.flatMap(r => r.mappingMethod ? [r.mappingMethod] : [])), byReason: counts(roots.flatMap(r => r.diagnostic ? [r.diagnostic] : [])), mappingCoverage: roots.length ? applicable(rational(roots.filter(r => r.root.locationState === "resolved").length, roots.length)) : { kind: "not-applicable", reason: "no-roots" } }
}

const replayBodySchema = z.strictObject({ ...snapshotFields, schemaVersion: z.literal(2), cases: z.array(externalProjectionSchema).min(1).max(1000), fullSnapshotDigest: digestSchema, selectedSliceDigest: digestSchema })
export const externalReplayBundleSchema = replayBodySchema.extend({ digest: digestSchema }).refine(({ digest, ...body }) => digest === hashJson(body) && body.selectedSliceDigest === hashJson(body.cases) && body.cases.length <= body.limits.cases && body.datasetBytes <= body.limits.datasetBytes && body.population.cases >= body.cases.length, "external replay commitment mismatch").refine(v => canonicalJson(v) === canonicalJson(JSON.parse(JSON.stringify(v, (_key, child) => typeof child === "string" ? redactFloor(child) : child))), "external replay identity is not redaction stable")
export type ExternalReplayBundle = z.infer<typeof externalReplayBundleSchema>
export function externalReplayBundle(snapshot: ExternalSnapshot, selected: readonly ExternalCase[]) {
  const { digest: fullSnapshotDigest, cases: _cases, ...fields } = snapshot
  const cases = selected.map(externalCaseProjection)
  const body = replayBodySchema.parse({ ...fields, schemaVersion: 2, cases, fullSnapshotDigest, selectedSliceDigest: hashJson(cases) })
  const bundle = externalReplayBundleSchema.parse({ ...body, digest: hashJson(body) })
  validateExternalProvenance(bundle)
  return bundle
}
export function externalSnapshotBinding(bundle: ExternalReplayBundle) {
  return { fullSnapshotDigest: bundle.fullSnapshotDigest, selectedSliceDigest: bundle.selectedSliceDigest, selectedCaseIds: bundle.cases.map(c => c.caseId), provenanceClass: bundle.provenance.kind, bundleDigest: bundle.digest, tolerantDistance: bundle.tolerantDistance, matcherVersion: bundle.matcherVersion, mappingPolicy: bundle.mappingPolicy }
}
const bindingSchema = z.strictObject({ fullSnapshotDigest: digestSchema, selectedSliceDigest: digestSchema, selectedCaseIds: z.array(digestSchema).min(1).max(1000), provenanceClass: z.enum(["official-authenticated", "official-dataset-only", "local-unverified"]), bundleDigest: digestSchema, tolerantDistance: z.int().min(0).max(100), matcherVersion: z.literal(LOCATOR_VERSION), mappingPolicy: z.literal(EXTERNAL_MAPPING_POLICY) })
const headerSchema = replayBodySchema.omit({ cases: true }).extend({ digest: digestSchema })
export const externalReplayEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("external-snapshot-header"), schemaVersion: z.literal(2), batchId: z.uuidv4(), header: headerSchema, chunkCount: z.int().positive().max(1000), caseCount: z.int().positive().max(1000), byteCount: z.int().positive().max(128 * 1024 * 1024) }),
  z.strictObject({ kind: z.literal("external-snapshot-chunk"), schemaVersion: z.literal(2), batchId: z.uuidv4(), ordinal: z.int().nonnegative().max(999), cases: z.array(externalProjectionSchema).min(1).max(1000), digest: digestSchema }),
  z.strictObject({ kind: z.literal("external-snapshot-commit"), schemaVersion: z.literal(2), batchId: z.uuidv4(), bundleDigest: digestSchema, chunksDigest: digestSchema })
]).refine(event => Buffer.byteLength(canonicalJson({ kind: "observation-run-finished", evidence: event })) <= 1024 * 1024, "external replay event exceeds 1 MiB")
export function externalReplayEvents(batchId: string, bundle: ExternalReplayBundle) {
  externalReplayBundleSchema.parse(bundle)
  validateExternalProvenance(bundle)
  const chunks: z.infer<typeof externalProjectionSchema>[][] = []
  for (const entry of bundle.cases) {
    const last = chunks.at(-1)
    if (!last || Buffer.byteLength(canonicalJson([...last, entry])) > 768 * 1024) chunks.push([entry])
    else last.push(entry)
  }
  const { cases, ...header } = bundle
  const events = chunks.map((cases, ordinal) => externalReplayEventSchema.parse({ kind: "external-snapshot-chunk", schemaVersion: 2, batchId, ordinal, cases, digest: hashJson(cases) }))
  return [externalReplayEventSchema.parse({ kind: "external-snapshot-header", schemaVersion: 2, batchId, header, chunkCount: chunks.length, caseCount: cases.length, byteCount: Buffer.byteLength(canonicalJson(cases)) }), ...events, externalReplayEventSchema.parse({ kind: "external-snapshot-commit", schemaVersion: 2, batchId, bundleDigest: bundle.digest, chunksDigest: hashJson(events) })]
}
export function loadExternalReplayEvents(raw: readonly unknown[], batch: FrozenBatch): ExternalReplayBundle {
  const events = raw.map(e => externalReplayEventSchema.parse(e)), header = events[0], commit = events.at(-1)
  if (header?.kind !== "external-snapshot-header" || commit?.kind !== "external-snapshot-commit" || events.some(e => e.batchId !== batch.batchId) || events.length !== header.chunkCount + 2) throw new Error("external replay is incomplete or conflicting")
  const chunks = events.slice(1, -1)
  const cases = chunks.flatMap((chunk, ordinal) => {
    if (chunk.kind !== "external-snapshot-chunk" || chunk.ordinal !== ordinal || chunk.digest !== hashJson(chunk.cases)) throw new Error("external replay chunk order or digest mismatch")
    return chunk.cases
  })
  if (commit.chunksDigest !== hashJson(chunks) || cases.length !== header.caseCount || Buffer.byteLength(canonicalJson(cases)) !== header.byteCount) throw new Error("external replay chunk commitment mismatch")
  const bundle = externalReplayBundleSchema.parse({ ...header.header, cases })
  if (commit.bundleDigest !== bundle.digest || hashJson(externalSnapshotBinding(bundle)) !== batch.truthDigest || new Set(cases.map(c => c.caseId)).size !== cases.length || canonicalJson([...new Set(batch.schedule.map(s => s.caseId))].sort()) !== canonicalJson(cases.map(c => c.caseId).sort())) throw new Error("external replay schedule binding mismatch")
  validateExternalProvenance(bundle)
  return bundle
}

export function partitionExternalOccurrences(observation: Observation) {
  const population = new Map<string, Occurrence["stage"]>()
  const ids = new Set([...observation.candidates, ...observation.candidateCap].map(c => c.id))
  if (ids.size !== observation.candidates.length + observation.candidateCap.length) throw new Error("duplicate external candidate identity")
  const verification = new Map(observation.verifications.map(v => [v.candidateId, v.decision]))
  if (verification.size !== observation.verifications.length || [...verification.keys()].some(id => !observation.candidates.some(c => c.id === id))) throw new Error("invalid external verification reference")
  const assign = (id: string, stage: Occurrence["stage"]) => {
    if (!ids.has(id) || population.has(id)) throw new Error("contradictory external candidate partition")
    population.set(id, stage)
  }
  const suppressedByFailure = observation.status === "failed" || observation.status === "budget-truncated" && observation.displayedIds.length === 0
  if (suppressedByFailure && (observation.displayedIds.length || observation.cappedIds.length || observation.duplicateIds.length)) throw new Error("failed external observation cannot publish keeps")
  for (const [members, stage] of [[observation.displayedIds, "displayed"], [observation.cappedIds, "publication-cap"], [observation.duplicateIds, "display-dedup"]] as const) {
    for (const id of members) {
      if (verification.get(id) !== "keep") throw new Error("publication requires an explicit keep verification")
      assign(id, stage)
    }
  }
  for (const candidate of observation.candidateCap) {
    if (verification.has(candidate.id)) throw new Error("candidate cap cannot have verification")
    assign(candidate.id, "candidate-cap")
  }
  for (const candidate of observation.candidates) if (!population.has(candidate.id)) {
    const decision = verification.get(candidate.id)
    if (decision === "keep") {
      if (!suppressedByFailure) throw new Error("kept external candidate lacks publication disposition")
      assign(candidate.id, "suppressed-by-failure")
      continue
    }
    if (decision === undefined && observation.status === "complete") throw new Error("complete external candidate lacks verification")
    assign(candidate.id, decision === "reject" ? "verification-reject" : "verification-unknown")
  }
  return population
}

export function sealExternalEvaluation(input: { batch: FrozenBatch; observations: readonly Observation[]; snapshot: ExternalReplayBundle }, arm: Arm | null = null) {
  const batch = input.batch
  if (batch.evidenceClass !== "automated-locator-proxy" || hashJson(externalSnapshotBinding(input.snapshot)) !== batch.truthDigest || input.snapshot.matcherVersion !== batch.matcherVersion || (input.snapshot.source === "swr-bench" ? batch.adapterVersion !== "swr-bench-v2" : batch.adapterVersion !== "aacr-bench-v2-v2")) throw new Error("external adapter snapshot identity mismatch")
  validateExternalProvenance(input.snapshot)
  for (const definition of batch.cases) {
    const sourceCase = input.snapshot.cases.find(c => c.caseId === definition.caseId)
    if (!sourceCase || canonicalJson(sourceCase.roots.map(r => r.root)) !== canonicalJson(definition.roots) || sourceCase.familyId !== definition.familyId || sourceCase.leakageGroup !== definition.leakageGroup || sourceCase.caseKind !== definition.caseKind || definition.baseSha !== (sourceCase.preparation.kind === "ready" ? sourceCase.preparation.baseSha : sourceCase.originalBase) || definition.headSha !== (sourceCase.preparation.kind === "ready" ? sourceCase.preparation.headSha : sourceCase.originalHead)) throw new Error("external case definition binding mismatch")
  }
  if (batch.suite !== `${input.snapshot.provenance.kind === "local-unverified" ? "external-local" : "external"}:${input.snapshot.source}`) throw new Error("external provenance suite mismatch")
  const byId = new Map(input.observations.map(o => [o.observationId, o]))
  if (byId.size !== input.observations.length || input.observations.some(o => o.batchId !== batch.batchId || !batch.schedule.some(s => s.observationId === o.observationId))) throw new Error("external observation outside frozen schedule")
  const cases = batch.cases.map(definition => {
    const attempts = batch.schedule.filter(s => s.caseId === definition.caseId).map(slot => {
      const observation = byId.get(slot.observationId)
      if (!observation) return {
        observationId: slot.observationId, arm: slot.arm, repeat: slot.repeat, supportedTasks: slot.tasks, execution: "missing" as const,
        recheckReceipts: [], materialLoss: definition.roots.filter(r => r.locationState === "location-unresolved").map(r => ({ rootId: r.rootId, reason: "location-unresolved" as const })), occurrences: [], rechecks: [], receipt: null
      }
      const evidence = z.object({ externalSnapshot: bindingSchema, "versions.json": z.object({ program: z.string(), discoverPrompt: z.string(), verifyPrompt: z.string() }).optional(), "coverage.json": z.object({ incompletePaths: z.array(z.object({ path: z.string() })), excludedPaths: z.array(z.object({ path: z.string() })) }).optional(), sessions: z.array(z.object({ name: z.string(), modelId: z.string(), usage: observationSchema.shape.usage })).optional() }).passthrough().parse(observation.evidence)
      if (canonicalJson(evidence.externalSnapshot) !== canonicalJson(externalSnapshotBinding(input.snapshot))) throw new Error("external observation snapshot binding mismatch")
      const sourceCase = input.snapshot.cases.find(c => c.caseId === slot.caseId)
      if (!sourceCase || canonicalJson(sourceCase.roots.map(r => r.root)) !== canonicalJson(definition.roots) || sourceCase.preparation.kind === "ready" && (sourceCase.preparation.baseSha !== definition.baseSha || sourceCase.preparation.headSha !== definition.headSha)) throw new Error("external case binding mismatch")
      const versions = evidence["versions.json"]
      if (observation.status === "complete" && !versions) throw new Error("completed external observation lacks version receipt")
      if (versions && (versions.program !== batch.provenance.programDigest || versions.discoverPrompt !== batch.provenance.promptDigests.discovery || versions.verifyPrompt !== batch.provenance.promptDigests.verification)) throw new Error("observation program or prompt provenance drift")
      const roots: LocatedItem[] = sourceCase.roots.filter(r => r.root.locationState === "resolved").map(r => ({ id: r.root.rootId, locations: r.locations }))
      const population = partitionExternalOccurrences(observation)
      const allCandidates = [...observation.candidates, ...observation.candidateCap]
      const matching = (tolerance: number) => {
        const located = (candidate: Observation["candidates"][number]): LocatedItem => {
          const { excerpt: _excerpt, ...location } = candidate.changeLocation
          return { id: candidate.id, locations: [location] }
        }
        const displayed = matchDisplayedLocators({ roots, displayed: allCandidates.filter(c => population.get(c.id) === "displayed").map(located), tolerance })
        const suppressed = attributeSuppressedLocators({ roots, displayedAssignment: displayed, suppressed: allCandidates.flatMap(c => {
          const stage = population.get(c.id)!
          return stage === "displayed" ? [] : [{ ...located(c), stage }]
        }), tolerance })
        return { assigned: new Map([...displayed.matches, ...displayed.duplicates, ...suppressed.assignments].map(m => [m.cardId, m.rootId])), ambiguous: new Set(suppressed.matches.filter(m => m.stage === "verification-reject" && suppressed.ambiguousVerificationEdges.some(e => e.rootId === m.rootId)).map(m => m.cardId)) }
      }
      const strict = matching(0), tolerant = matching(input.snapshot.tolerantDistance)
      const occurrences: Occurrence[] = allCandidates.map(candidate => {
        const { id: _id, ...content } = candidate
        const disposition = (match: typeof strict): Occurrence["disposition"] => match.ambiguous.has(candidate.id) ? { kind: "undecidable" } : match.assigned.has(candidate.id) ? { kind: "known", rootId: match.assigned.get(candidate.id)! } : { kind: "false-positive" }
        return { id: candidate.id, contentDigest: hashJson(content), displayed: population.get(candidate.id) === "displayed", stage: population.get(candidate.id)!, disposition: disposition(strict), tolerantDisposition: disposition(tolerant) }
      })
      const coverage = evidence["coverage.json"]
      const materialLoss = definition.roots.flatMap<{ rootId: string; reason: "location-unresolved" | "material-incomplete" | "intentional-exclusion" }>(r => {
        if (r.locationState === "location-unresolved") return [{ rootId: r.rootId, reason: "location-unresolved" as const }]
        if (r.paths.some(path => coverage?.incompletePaths.some(p => p.path === path))) return [{ rootId: r.rootId, reason: "material-incomplete" as const }]
        if (r.paths.some(path => coverage?.excludedPaths.some(p => p.path === path))) return [{ rootId: r.rootId, reason: "intentional-exclusion" as const }]
        return []
      })
      return { observationId: slot.observationId, arm: slot.arm, repeat: slot.repeat, supportedTasks: slot.tasks, execution: observation.status, recheckReceipts: [], materialLoss, occurrences, rechecks: [], receipt: { physicalRunId: observation.physicalRunId, route: batch.provenance.routing, physicalUsage: observation.physicalUsage, logicalUsage: observation.usage, sessions: evidence.sessions ?? [], timingProvenance: "measured" as const, wallMs: Math.round(observation.wallMs), sessionWorkMs: Math.round(observation.sessionWorkMs) } }
    })
    return normalizedCaseSchema.parse({ source: batch.adapterVersion, caseId: definition.caseId, familyId: definition.familyId, leakageGroup: definition.leakageGroup, snapshot: { baseSha: definition.baseSha, headSha: definition.headSha }, caseKind: definition.caseKind, evidenceClass: batch.evidenceClass, supportedTasks: ["discovery"], roots: definition.roots, attempts })
  })
  return sealEvaluation({ batch, cases, judgmentsDigest: hashJson([]), arm })
}

export const externalMetricsExportSchema = evaluationMetricsExportSchema.extend({
  externalEvidence: z.strictObject({ schemaVersion: z.literal(1), provenance: externalProvenanceSchema, datasetPin: datasetPinSchema.nullable(), receiptBundleDigest: digestSchema, fullSnapshotDigest: digestSchema, selectedSliceDigest: digestSchema })
})
export function externalEvidence(bundle: ExternalReplayBundle) {
  return { schemaVersion: 1, provenance: bundle.provenance, datasetPin: bundle.provenance.kind === "local-unverified" ? null : DATASET_PINS.find(p => hashJson(p) === (bundle.provenance.kind !== "local-unverified" ? bundle.provenance.datasetPinDigest : "")) ?? null, receiptBundleDigest: bundle.digest, fullSnapshotDigest: bundle.fullSnapshotDigest, selectedSliceDigest: bundle.selectedSliceDigest }
}
export function externalDiagnostics(input: { batch: FrozenBatch; observations: readonly Observation[]; snapshot: ExternalReplayBundle }) {
  const seal = sealExternalEvaluation(input)
  const pooled = (tolerant: boolean) => {
    let displayed = 0, matched = 0, scheduledRoots = 0
    for (const c of seal.cases) for (const a of c.attempts) {
      scheduledRoots += c.roots.length
      const cards = a.occurrences.filter(o => o.displayed)
      displayed += cards.length
      matched += new Set(cards.flatMap(o => { const d = tolerant ? o.tolerantDisposition : o.disposition; return d?.kind === "known" ? [d.rootId] : [] })).size
    }
    return { matched, displayed, scheduledRoots, precision: displayed ? applicable(rational(matched, displayed)) : unavailable("no-displayed-cards"), recall: scheduledRoots ? applicable(rational(matched, scheduledRoots)) : { kind: "not-applicable", reason: "no-roots" }, f1: displayed + scheduledRoots ? applicable(rational(2 * matched, displayed + scheduledRoots)) : { kind: "not-applicable", reason: "no-roots-or-cards" } }
  }
  const assignments = input.observations.map(observation => {
    const slot = input.batch.schedule.find(s => s.observationId === observation.observationId)!
    const sourceCase = input.snapshot.cases.find(c => c.caseId === slot.caseId)!
    const roots = sourceCase.roots.filter(r => r.root.locationState === "resolved").map(r => ({ id: r.root.rootId, locations: r.locations }))
    const population = partitionExternalOccurrences(observation)
    const cards = [...observation.candidates, ...observation.candidateCap].map(c => ({ id: c.id, locations: [{ side: c.changeLocation.side, path: c.changeLocation.path, startLine: c.changeLocation.startLine, endLine: c.changeLocation.endLine }] }))
    const assign = (tolerance: number) => {
      const displayed = matchDisplayedLocators({ roots, displayed: cards.filter(c => population.get(c.id) === "displayed"), tolerance })
      const suppressed = attributeSuppressedLocators({ roots, displayedAssignment: displayed, suppressed: cards.flatMap(c => { const stage = population.get(c.id)!; return stage === "displayed" ? [] : [{ ...c, stage }] }), tolerance })
      return { displayed, suppressed }
    }
    return { observationId: observation.observationId, strict: assign(0), tolerant: assign(input.snapshot.tolerantDistance) }
  })
  const observed = new Map(input.observations.map(observation => [observation.observationId, observation]))
  const execution = aggregateDiagnostics(input.batch.schedule.map(slot => observed.get(slot.observationId)))
  return { schemaVersion: 3, binding: externalSnapshotBinding(input.snapshot), mapping: mappingDiagnostics(input.snapshot), execution, pooled: { strict: pooled(false), tolerant: pooled(true) }, assignments }
}

export function simulateExternalPublication(run: ReviewRun): boolean {
  const { result } = run.artifacts
  if (result.status !== "complete" && result.status !== "partial") return false
  if (boundCoverageForPublication(result.coverage).truncated) return false
  const candidates = new Map((run.discovery?.candidates ?? run.failure?.candidates ?? []).map(candidate => [candidate.id, candidate]))
  const kept = [...result.issues]
  for (const verification of run.discovery?.verifications ?? run.failure?.verifications ?? []) {
    if (verification.decision !== "keep") continue
    const candidate = candidates.get(verification.candidateId)
    if (!candidate) return false
    kept.push({ candidate, verification })
  }
  if (kept.some(({ candidate, verification }) => candidate.externalCitations?.length || verification.externalEvidence?.length)) return false
  const files = new Map(run.context.files.filter(file => file.included).map(file => [JSON.stringify([file.side, file.path]), file]))
  const refs = kept.flatMap(({ candidate, verification }) => [candidate.changeLocation, ...candidate.citations, ...verification.evidence])
  const sources = refs.map(({ side, path }) => files.get(JSON.stringify([side, path])))
  if (sources.some(source => source === undefined)) return false
  try {
    checkCitationSourceBytes(sources.flatMap(source => source ? [source] : []), result.snapshot)
    return true
  } catch { return false }
}

export async function validateExternalCorpus(paths: { swr: string; aacr: string }) {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "external-corpus-"))
  try {
    const verify = async (path: string, source: ExternalSnapshot["source"], expected: number) => {
      const snapshot = await readExternalSnapshot(path)
      const pin = DATASET_PINS.find(candidate => candidate.source === source)!
      const expectedCases = SOURCE_RECEIPTS.filter(receipt => receipt.datasetPinDigest === hashJson(pin)).map(receipt => receipt.caseId).sort()
      if (snapshot.source !== source || snapshot.provenance.kind !== "official-authenticated" || snapshot.tolerantDistance !== 3 || expectedCases.length !== expected ||
        canonicalJson(snapshot.cases.map(entry => entry.caseId).sort()) !== canonicalJson(expectedCases)) throw new Error("external corpus differs from the pinned " + source + " membership")
      const failures = []
      for (const entry of snapshot.cases) {
        const directory = join(scratch, entry.caseId)
        try {
          if (entry.roots.some(root => root.root.locationState !== "resolved")) throw new Error("unresolved locator")
          await prepareExternalCase(path, entry, directory)
        } catch (error) { failures.push({ caseId: entry.caseId, reason: error instanceof Error ? error.message : "invalid material" }) }
        finally { await rm(directory, { recursive: true, force: true }) }
      }
      return { source, digest: snapshot.digest, selectedCaseIds: expectedCases, ready: expected - failures.length, failures }
    }
    const swr = await verify(paths.swr, "swr-bench", 8), aacr = await verify(paths.aacr, "aacr-bench-v2", 7)
    return { ready: swr.failures.length + aacr.failures.length === 0, swr, aacr }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}
