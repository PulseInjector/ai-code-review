import { z } from "zod"
import { constants } from "node:fs"
import { open, mkdir, readFile, writeFile, rename, rm, lstat, realpath } from "node:fs/promises"
import { dirname, join, resolve, relative } from "node:path"
import { gunzipSync } from "node:zlib"
import { createHash } from "node:crypto"
import { canonicalJson, hashJson, hashText } from "./canonical-json"
import { digestSchema, gitShaSchema, repositoryNameSchema } from "./identity"
import { relativePathSchema } from "./contracts"
import { hardenedGitEnvironment, gitHardening } from "./git-blobs"
import { rootSchema, normalizedCaseSchema, observationSchema, type FrozenBatch, type Observation, type Arm, type Occurrence } from "./eval-contracts"
import { sealEvaluation } from "./eval-metrics"
import { compatibleDistance, locatorSchema, matchLocators, LOCATOR_VERSION, type LocatedItem, type Locator } from "./eval-locator"

export const externalLimits = Object.freeze({ compressedBytes: 32 * 1024 * 1024, expandedBytes: 128 * 1024 * 1024, fileBytes: 2 * 1024 * 1024, files: 10_000, datasetBytes: 128 * 1024 * 1024, totalArchiveBytes: 512 * 1024 * 1024, cases: 1000 })
const sourceSchema = z.enum(["swr-bench", "aacr-bench-v2"])
const fileRefSchema = z.strictObject({ path: relativePathSchema, sha256: digestSchema })
const licenseSchema = z.strictObject({ spdxId: z.string().min(1), text: z.string().min(1).max(100_000) })
const pairSchema = z.strictObject({ repository: repositoryNameSchema, baseSha: gitShaSchema, headSha: gitShaSchema, license: licenseSchema, before: fileRefSchema, after: fileRefSchema })
export const repositoryPairsSchema = z.strictObject({ schemaVersion: z.literal(1), pairs: z.array(pairSchema).max(1000) })
export const externalImportSchema = z.strictObject({
  schemaVersion: z.literal(1), source: sourceSchema, upstream: z.enum(["ZZR0/SWRench", "Alibaba-Aone/aacr-bench"]),
  revision: gitShaSchema, license: licenseSchema, dataset: fileRefSchema,
  pairs: z.array(pairSchema).max(1000), tolerantDistance: z.int().min(0).max(100).default(3)
}).refine(v => v.source === "swr-bench" ? v.upstream === "ZZR0/SWRench" && v.license.spdxId === "MIT" : v.upstream === "Alibaba-Aone/aacr-bench" && v.license.spdxId === "Apache-2.0", "source or license mismatch")
const externalRootSchema = z.strictObject({ root: rootSchema, locations: z.array(locatorSchema), diagnostic: z.string().nullable() })
export const externalCaseSchema = z.strictObject({
  caseId: digestSchema, familyId: z.string(), leakageGroup: z.string(), repository: repositoryNameSchema,
  originalBase: gitShaSchema, originalHead: gitShaSchema, caseKind: z.enum(["defect", "clean"]),
  roots: z.array(externalRootSchema).max(512),
  preparation: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("ready"), before: fileRefSchema, after: fileRefSchema, license: licenseSchema, baseSha: gitShaSchema, headSha: gitShaSchema }),
    z.strictObject({ kind: z.literal("failed"), reason: z.string().min(1) })
  ])
}).refine(c => (c.caseKind === "clean" ? c.roots.length === 0 : c.roots.length > 0) && new Set(c.roots.map(r => r.root.rootId)).size === c.roots.length && c.roots.every(r => r.root.locationState === "resolved" ? r.locations.length > 0 && r.diagnostic === null : r.locations.length === 0 && r.diagnostic !== null), "invalid external roots")
const snapshotBodySchema = z.strictObject({
  externalSnapshotSchema: z.literal(1), source: sourceSchema, upstream: z.string(), revision: gitShaSchema, license: licenseSchema,
  datasetDigest: digestSchema, importDigest: digestSchema,
  limits: z.strictObject({ compressedBytes: z.literal(externalLimits.compressedBytes), expandedBytes: z.literal(externalLimits.expandedBytes), fileBytes: z.literal(externalLimits.fileBytes), files: z.literal(externalLimits.files), datasetBytes: z.literal(externalLimits.datasetBytes), totalArchiveBytes: z.literal(externalLimits.totalArchiveBytes), cases: z.literal(externalLimits.cases) }), matcherVersion: z.literal(LOCATOR_VERSION),
  tolerantDistance: z.int().min(0).max(100), cases: z.array(externalCaseSchema).min(1).max(externalLimits.cases)
})
export const externalSnapshotSchema = snapshotBodySchema.extend({ digest: digestSchema })
  .refine(({ digest, ...body }) => digest === hashJson(body), "external snapshot digest mismatch")
  .refine(v => new Set(v.cases.map(c => c.caseId)).size === v.cases.length, "duplicate external case")
  .refine(v => v.source === "swr-bench"
    ? v.upstream === "ZZR0/SWRench" && v.revision === "67ae1d4395ac05f800d62b0e13678eadeb9fa5c7" && v.license.spdxId === "MIT"
    : v.upstream === "Alibaba-Aone/aacr-bench" && v.revision === "372237f3c35ef61e3eeb90e1fcb0eb465c19bef2" && v.license.spdxId === "Apache-2.0", "unregistered upstream revision or license")
export type ExternalSnapshot = z.infer<typeof externalSnapshotSchema>
export type ExternalSnapshotCase = z.infer<typeof externalCaseSchema>
type ExternalCase = ExternalSnapshotCase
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
  if (sha256(bytes) !== ref.sha256) throw new Error("input checksum mismatch")
  return bytes
}
const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes)

// Admit the complete archive before writing any entry. Git metadata is never opened.
export function admitSourceArchive(compressed: Uint8Array): Map<string, Uint8Array> {
  if (compressed.length > externalLimits.compressedBytes) throw new Error("compressed archive exceeds limit")
  const bytes = compressed[0] === 31 && compressed[1] === 139 ? gunzipSync(compressed, { maxOutputLength: externalLimits.expandedBytes }) : compressed
  if (bytes.length > externalLimits.expandedBytes || bytes.length % 512) throw new Error("invalid or oversized tar archive")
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
    if (++entries > externalLimits.files) throw new Error("archive entry count exceeds limit")
    const checksum = [...header].reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 32 : b), 0)
    if (checksum !== octal(header, 148, 8)) throw new Error("invalid tar checksum")
    const type = header[156] ?? 0, size = octal(header, 124, 12)
    if (type === 103) {
      const payload = utf8(bytes.subarray(offset + 512, offset + 512 + size))
      if (size > 256 || !/^52 comment=[0-9a-f]{40}\n$/u.test(payload)) throw new Error("unsupported global archive metadata")
      offset += 512 + Math.ceil(size / 512) * 512
      continue
    }
    if (![0, 48, 53].includes(type)) throw new Error("archive links, devices, and extension entries are forbidden")
    const prefix = text(header, 345, 155), name = text(header, 0, 100)
    const path = relativePathSchema.parse(`${prefix ? `${prefix}/` : ""}${name}`.replace(/\/$/u, ""))
    if (seen.has(path)) throw new Error("duplicate archive entry")
    seen.add(path)
    if (size > externalLimits.fileBytes || offset + 512 + size > bytes.length) throw new Error("archive file exceeds limit or is truncated")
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
export async function reconstructExternalRepository(directory: string, before: Map<string, Uint8Array>, after: Map<string, Uint8Array>) {
  await mkdir(directory, { mode: 0o700 })
  const fsmonitorSetting = gitSupportsFsmonitorSetting() ? ["-c", "core.fsmonitor=false"] : []
  const git = (args: string[], stdin?: Uint8Array) => {
    const result = Bun.spawnSync(["git", "--no-replace-objects", ...gitHardening, ...fsmonitorSetting, "-C", directory, ...args], { env: externalGitEnvironment(), stdin, stdout: "pipe", stderr: "pipe", timeout: 20_000, maxBuffer: externalLimits.expandedBytes })
    if (result.exitCode !== 0) throw new Error("external snapshot Git operation failed")
    return utf8(result.stdout).trim()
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
  const baseSha = gitShaSchema.parse(git(["commit-tree", tree(before), "-m", "Fixed source base"]))
  const headSha = gitShaSchema.parse(git(["commit-tree", tree(after), "-p", baseSha, "-m", "Fixed source head"]))
  git(["update-ref", "refs/heads/main", headSha])
  return { baseSha, headSha, diff: git(["diff", "--no-ext-diff", "--no-textconv", "--unified=3", baseSha, headSha, "--"]) }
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
function frozenRoot(id: string, locations: Locator[], diagnostic: string | null) {
  return externalRootSchema.parse({ root: { rootId: id, locationState: locations.length ? "resolved" : "location-unresolved", severity: "unknown", businessRule: "External annotated location", trigger: "External annotated location", rootCause: "Locator proxy annotation", consequence: "Not semantically adjudicated", paths: [...new Set(locations.map(l => l.path))] }, locations, diagnostic })
}
function parseRecords(source: ExternalSnapshot["source"], bytes: Uint8Array): ExternalCase[] {
  const text = utf8(bytes), raw: unknown = text.trimStart().startsWith("[") ? JSON.parse(text) : text.trim().split("\n").map(line => JSON.parse(line))
  const rows = z.array(z.unknown()).min(1).max(10_000).parse(raw)
  if (source === "swr-bench") return rows.map(value => {
    const row = swrSchema.parse(value), head = row.pr_commits[row.pr_commits.length - 1]!.sha
    const caseId = hashJson([source, row.repo, row.instance_id, row.base_commit, head])
    const roots = row.change_introduced ? row.changes.map((change, i) => frozenRoot(hashJson([caseId, i]), [], change.change_introducing ? "mapping-awaits-fixed-diff" : "missing-introducing-snippet")) : []
    if (row.change_introduced && !roots.length) roots.push(frozenRoot(hashJson([caseId, "missing-root"]), [], "missing-change-annotation"))
    const consistent = row.change_introduced === (row.changes.length > 0) && row.changes.every(c => c.change_introducing !== undefined)
    return externalCaseSchema.parse({ caseId, familyId: row.instance_id, leakageGroup: row.repo, repository: row.repo, originalBase: row.base_commit, originalHead: head, caseKind: row.change_introduced ? "defect" : "clean", roots, preparation: { kind: "failed", reason: consistent ? "missing-source-pair" : "inconsistent-or-incomplete-label" } })
  })
  const grouped = new Map<string, ExternalCase>()
  for (const value of rows) {
    const row = aacrSchema.parse(value), repository = repositoryNameSchema.parse(row.pr_url.split("/").slice(3, 5).join("/"))
    const caseId = hashJson([source, row.pr_url, row.pr_source_commit, row.pr_target_commit])
    let current = grouped.get(caseId)
    if (!current) {
      current = { caseId, familyId: row.pr_url, leakageGroup: repository, repository, originalBase: row.pr_source_commit, originalHead: row.pr_target_commit, caseKind: "defect", roots: [], preparation: { kind: "failed", reason: "missing-source-pair" } }
      grouped.set(caseId, current)
    }
    const location = locatorSchema.safeParse({ side: "head", path: row.path, startLine: row.from_line, endLine: row.to_line })
    const accepted = row.label === 1 && row.side === "right"
    const id = hashJson([caseId, hashJson(value)])
    if (current.roots.some(r => r.root.rootId === id)) throw new Error("duplicate external annotation")
    current.roots.push(frozenRoot(id, accepted && location.success ? [location.data] : [], !accepted ? "unsupported-label-or-side" : location.success ? null : "invalid-location"))
    if (!accepted) current.preparation = { kind: "failed", reason: "unsupported-label-or-side" }
  }
  return [...grouped.values()].map(v => externalCaseSchema.parse(v))
}

export async function importExternalSnapshot(input: { source: string; input: string; repos?: string; out: string }) {
  const descriptorPath = resolve(input.input), descriptorBytes = await boundedFile(descriptorPath, 1024 * 1024)
  const descriptor = externalImportSchema.parse(JSON.parse(utf8(descriptorBytes)))
  const expected = descriptor.source === "swr-bench"
    ? { revision: "67ae1d4395ac05f800d62b0e13678eadeb9fa5c7", license: "MIT" }
    : { revision: "372237f3c35ef61e3eeb90e1fcb0eb465c19bef2", license: "Apache-2.0" }
  if (descriptor.source !== input.source || descriptor.revision !== expected.revision || descriptor.license.spdxId !== expected.license)
    throw new Error("external source revision or license is not the pinned version")
  const out = resolve(input.out)
  if (await lstat(out).then(() => true, e => { if (e.code === "ENOENT") return false; throw e })) throw new Error("import output must be new")
  if (!(await lstat(dirname(out))).isDirectory()) throw new Error("import output parent must exist")
  const bytes = await readReference(dirname(descriptorPath), descriptor.dataset, externalLimits.datasetBytes)
  const cases = parseRecords(descriptor.source, bytes)
  if (cases.length > externalLimits.cases || new Set(cases.map(c => c.caseId)).size !== cases.length) throw new Error("external case limit or duplicate case")
  const pairPath = input.repos ? resolve(input.repos) : descriptorPath
  const pairs = input.repos ? repositoryPairsSchema.parse(JSON.parse(utf8(await boundedFile(pairPath, 1024 * 1024)))).pairs : descriptor.pairs
  if (new Set(pairs.map(p => canonicalJson([p.repository, p.baseSha, p.headSha]))).size !== pairs.length) throw new Error("duplicate source pair")
  const swrRows: z.infer<typeof swrSchema>[] = descriptor.source === "swr-bench" ? (utf8(bytes).trimStart().startsWith("[") ? z.array(swrSchema).parse(JSON.parse(utf8(bytes))) : utf8(bytes).trim().split("\n").map(l => swrSchema.parse(JSON.parse(l)))) : []
  await mkdir(out, { mode: 0o700 })
  try {
    const copied = new Map<string, { before: z.infer<typeof fileRefSchema>; after: z.infer<typeof fileRefSchema> }>()
    const seenArchiveDigests = new Set<string>()
    let admittedArchiveBytes = 0
    for (const entry of cases) {
      const pair = pairs.find(p => p.repository === entry.repository && p.baseSha === entry.originalBase && p.headSha === entry.originalHead)
      if (!pair || entry.roots.some(r => r.diagnostic === "unsupported-label-or-side") || entry.preparation.kind === "failed" && entry.preparation.reason === "inconsistent-or-incomplete-label") continue
      let beforeBytes: Uint8Array, afterBytes: Uint8Array
      try {
        beforeBytes = await readReference(dirname(pairPath), pair.before, externalLimits.compressedBytes)
        afterBytes = await readReference(dirname(pairPath), pair.after, externalLimits.compressedBytes)
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          entry.preparation = { kind: "failed", reason: "missing-source-archive" }
          continue
        }
        throw error
      }
      for (const [archiveRef, archiveBytes] of [[pair.before, beforeBytes], [pair.after, afterBytes]] as const) if (!seenArchiveDigests.has(archiveRef.sha256)) {
        seenArchiveDigests.add(archiveRef.sha256)
        admittedArchiveBytes += archiveBytes.byteLength
        if (admittedArchiveBytes > externalLimits.totalArchiveBytes) throw new Error("source archives exceed aggregate import byte limit")
      }
      const before = stripArchiveRoot(admitSourceArchive(beforeBytes)), after = stripArchiveRoot(admitSourceArchive(afterBytes))
      const declaredLicense = pair.license.text.replace(/\r\n?/gu, "\n").trim()
      const licenseFiles = [...before, ...after].filter(([path]) => /(?:^|\/)(?:LICENSE|LICENCE|COPYING)(?:\.[^/]*)?$/iu.test(path))
      if (!licenseFiles.some(([, body]) => { try { return utf8(body).replace(/\r\n?/gu, "\n").trim() === declaredLicense } catch { return false } }))
        throw new Error("declared repository license does not match a source archive license file")
      const temporary = join(out, `.repository-${entry.caseId}`)
      try {
        const prepared = await reconstructExternalRepository(temporary, before, after)
        const fixed = snippetLocations(prepared.diff)
        if (descriptor.source === "swr-bench") {
          const row = swrRows.find(r => r.instance_id === entry.familyId)!
          entry.roots = row.changes.map((change, i) => {
            const snippets = change.change_introducing ? snippetLocations(change.change_introducing.code_snippet) : []
            const mapped = snippets.filter(l => fixed.some(f => f.path === l.path && f.startLine <= l.startLine && f.endLine >= l.endLine))
            const validated = mapped.filter(l => { const file = after.get(l.path); return file && utf8(file).split("\n").length >= l.endLine })
            return frozenRoot(hashJson([entry.caseId, i]), validated, validated.length ? null : "snippet-not-in-fixed-pr-diff")
          })
        } else entry.roots = entry.roots.map(r => {
          const valid = r.locations.filter(l => { const file = after.get(l.path); if (!file) return false; try { const lines = utf8(file).split("\n"); return fixed.some(f => f.path === l.path && f.startLine <= l.startLine && f.endLine >= l.endLine) && lines.length >= l.endLine && lines.slice(l.startLine - 1, l.endLine).every(line => line.length > 0) } catch { return false } })
          return frozenRoot(r.root.rootId, valid, valid.length ? null : r.diagnostic ?? "location-outside-fixed-source")
        })
        const pairKey = hashJson([sha256(beforeBytes), sha256(afterBytes)])
        let refs = copied.get(pairKey)
        if (!refs) {
          const beforeRef = { path: `${pairKey}-before.tar`, sha256: sha256(beforeBytes) }, afterRef = { path: `${pairKey}-after.tar`, sha256: sha256(afterBytes) }
          await writeFile(join(out, beforeRef.path), beforeBytes, { flag: "wx", mode: 0o600 })
          await writeFile(join(out, afterRef.path), afterBytes, { flag: "wx", mode: 0o600 })
          refs = { before: beforeRef, after: afterRef }
          copied.set(pairKey, refs)
        }
        entry.preparation = { kind: "ready", before: refs.before, after: refs.after, license: pair.license, baseSha: prepared.baseSha, headSha: prepared.headSha }
      } finally { await rm(temporary, { recursive: true, force: true }) }
    }
    const body = snapshotBodySchema.parse({ externalSnapshotSchema: 1, source: descriptor.source, upstream: descriptor.upstream, revision: descriptor.revision, license: descriptor.license, datasetDigest: descriptor.dataset.sha256, importDigest: hashJson({ descriptor, pairs }), limits: externalLimits, matcherVersion: LOCATOR_VERSION, tolerantDistance: descriptor.tolerantDistance, cases: cases.sort((a, b) => a.caseId < b.caseId ? -1 : 1) })
    const snapshot = externalSnapshotSchema.parse({ ...body, digest: hashJson(body) })
    await writeFile(join(out, ".manifest.tmp"), `${canonicalJson(snapshot)}\n`, { flag: "wx", mode: 0o600 })
    await rename(join(out, ".manifest.tmp"), join(out, "manifest.json"))
    return { manifestPath: join(out, "manifest.json"), digest: snapshot.digest, source: snapshot.source, cases: snapshot.cases.length, failed: snapshot.cases.filter(c => c.preparation.kind === "failed").length }
  } catch (error) { await rm(out, { recursive: true, force: true }); throw error }
}
export async function readExternalSnapshot(path: string) {
  const snapshot = externalSnapshotSchema.parse(JSON.parse(utf8(await boundedFile(resolve(path), externalLimits.datasetBytes))))
  return snapshot
}
export async function prepareExternalCase(snapshotPath: string, entry: ExternalCase, directory: string) {
  if (entry.preparation.kind === "failed") throw new Error(entry.preparation.reason)
  const before = stripArchiveRoot(admitSourceArchive(await readReference(dirname(resolve(snapshotPath)), entry.preparation.before, externalLimits.compressedBytes)))
  const after = stripArchiveRoot(admitSourceArchive(await readReference(dirname(resolve(snapshotPath)), entry.preparation.after, externalLimits.compressedBytes)))
  const prepared = await reconstructExternalRepository(directory, before, after)
  if (prepared.baseSha !== entry.preparation.baseSha || prepared.headSha !== entry.preparation.headSha) throw new Error("reconstructed snapshot identity mismatch")
  return prepared
}

export function sealExternalEvaluation(input: { batch: FrozenBatch; observations: readonly Observation[]; snapshot: ExternalSnapshot }, arm: Arm | null = null) {
  const batch = input.batch
  if (batch.evidenceClass !== "automated-locator-proxy" || input.snapshot.digest !== batch.truthDigest || input.snapshot.matcherVersion !== batch.matcherVersion || (input.snapshot.source === "swr-bench" ? batch.adapterVersion !== "swr-bench-v1" : batch.adapterVersion !== "aacr-bench-v2-v1")) throw new Error("external adapter snapshot identity mismatch")
  const byId = new Map(input.observations.map(o => [o.observationId, o]))
  if (byId.size !== input.observations.length || input.observations.some(o => o.batchId !== batch.batchId || !batch.schedule.some(s => s.observationId === o.observationId))) throw new Error("external observation outside frozen schedule")
  const cases = batch.cases.map(definition => {
    const attempts = batch.schedule.filter(s => s.caseId === definition.caseId).map(slot => {
      const observation = byId.get(slot.observationId)
      if (!observation) return {
        observationId: slot.observationId, arm: slot.arm, repeat: slot.repeat, supportedTasks: slot.tasks, execution: "missing" as const,
        recheckReceipts: [], materialLoss: definition.roots.filter(r => r.locationState === "location-unresolved").map(r => ({ rootId: r.rootId, reason: "location-unresolved" as const })), occurrences: [], rechecks: [], receipt: null
      }
      const evidence = z.object({ externalSnapshot: z.strictObject({ digest: digestSchema, matcherVersion: z.string() }), "versions.json": z.object({ program: z.string(), discoverPrompt: z.string(), verifyPrompt: z.string() }).optional(), "coverage.json": z.object({ incompletePaths: z.array(z.object({ path: z.string() })), excludedPaths: z.array(z.object({ path: z.string() })) }).optional(), sessions: z.array(z.object({ name: z.string(), modelId: z.string(), usage: observationSchema.shape.usage })).optional() }).passthrough().parse(observation.evidence)
      if (evidence.externalSnapshot.digest !== batch.truthDigest || evidence.externalSnapshot.matcherVersion !== batch.matcherVersion) throw new Error("external observation snapshot binding mismatch")
      const sourceCase = input.snapshot.cases.find(c => c.caseId === slot.caseId)
      if (!sourceCase || canonicalJson(sourceCase.roots.map(r => r.root)) !== canonicalJson(definition.roots) || sourceCase.preparation.kind === "ready" && (sourceCase.preparation.baseSha !== definition.baseSha || sourceCase.preparation.headSha !== definition.headSha)) throw new Error("external case binding mismatch")
      const versions = evidence["versions.json"]
      if (versions && (versions.program !== batch.provenance.programDigest || versions.discoverPrompt !== batch.provenance.promptDigests.discovery || versions.verifyPrompt !== batch.provenance.promptDigests.verification)) throw new Error("observation program or prompt provenance drift")
      const roots: LocatedItem[] = sourceCase.roots.filter(r => r.root.locationState === "resolved").map(r => ({ id: r.root.rootId, locations: r.locations }))
      const allCandidates = [...observation.candidates, ...observation.candidateCap]
      const matching = (tolerance: number) => {
        const cards: LocatedItem[] = allCandidates.map(c => {
          const { excerpt: _excerpt, ...location } = c.changeLocation
          return { id: c.id, locations: [location] }
        })
        const matches = matchLocators({ roots, cards, tolerance })
        const assigned = new Map(matches.map(match => [match.cardId, match.rootId]))
        const creditedRoots = new Set(matches.map(match => match.rootId))
        // Extra cards can be marked as duplicates of a credited root, but cannot
        // create another root match or increase the one-to-one assignment count.
        for (const card of cards) if (!assigned.has(card.id)) {
          const duplicate = roots.filter(r => creditedRoots.has(r.id)).map(root => ({ root, distance: compatibleDistance(card, root) })).filter(v => v.distance !== null && v.distance <= tolerance).sort((a,b) => a.distance! - b.distance! || a.root.id.localeCompare(b.root.id))[0]
          if (duplicate) assigned.set(card.id, duplicate.root.id)
        }
        return assigned
      }
      const strict = matching(0), tolerant = matching(input.snapshot.tolerantDistance)
      const occurrences: Occurrence[] = allCandidates.map(candidate => {
        const verification = observation.verifications.find(v => v.candidateId === candidate.id)
        const stage: Occurrence["stage"] = observation.displayedIds.includes(candidate.id) ? "displayed" : observation.candidateCap.some(c => c.id === candidate.id) ? "candidate-cap" : observation.cappedIds.includes(candidate.id) ? "publication-cap" : observation.duplicateIds.includes(candidate.id) ? "display-dedup" : verification?.decision === "reject" ? "verification-reject" : "verification-unknown"
        const { id: _id, ...content } = candidate
        return { id: candidate.id, contentDigest: hashJson(content), displayed: observation.displayedIds.includes(candidate.id), stage, disposition: strict.has(candidate.id) ? { kind: "known", rootId: strict.get(candidate.id)! } : { kind: "false-positive" }, tolerantDisposition: tolerant.has(candidate.id) ? { kind: "known", rootId: tolerant.get(candidate.id)! } : { kind: "false-positive" } }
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
