import { readBaseServiceContext, serviceContextCatalog, serviceSourcePath, type ServiceContext, type ServiceContextCatalog } from "./service-context"
import { changedIdentifiers, createEvidenceIndex, supportsLexicalEvidence } from "./evidence-index"
import { readGitBlobs, decodeTextBlob, hardenedGitEnvironment, gitHardening, gitBatchFraming } from "./git-blobs"
import { createCoverageClassifier, isServiceContextPath, parseMigrationRoots, type CoveragePolicy, type ExcludedPath, type IncompletePath, type PathAdmission } from "./coverage"
import { renameSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { parseSnapshot, relativePathSchema, type Snapshot } from "./contracts"
import { createReviewFingerprint, selectReviewScope, type CompleteCheckpoint } from "./state"
import { type ReviewFingerprintInput, type ReviewScope } from "./scope"
import { digestSchema as sha256Schema } from "./identity"
import { createHash } from "node:crypto"

export const reviewLimitsSchema = z.strictObject({
  maxChangedFiles: z.int().nonnegative(),
  maxPatchBytes: z.int().nonnegative(),
  maxSnapshotBytes: z.int().nonnegative(),
})

export const reviewConfigurationSchema = reviewLimitsSchema.extend({ migrationRoots: z.array(relativePathSchema.refine((path) => !path.split("/").includes(".git"))).max(128).optional() })
export function parseReviewConfiguration(value: unknown): ReviewLimits {
  const configuration = reviewConfigurationSchema.parse(value)
  return { maxChangedFiles: configuration.maxChangedFiles, maxPatchBytes: configuration.maxPatchBytes, maxSnapshotBytes: configuration.maxSnapshotBytes }
}

export type ReviewLimits = z.infer<typeof reviewLimitsSchema>
export type ReviewInput = { repo: string; base: string; head: string; out: string }
export type OmissionReason = "unsafe-path" | "excluded-path" | "non-text" | "non-regular" | "changed-file-limit" | "patch-limit" | "snapshot-limit" | "security-policy"
export type FileEntry = {
  side: "merge-base" | "head"
  path: string
  mode: string
  oid: string
  bytes: number
  included: boolean
  reason?: OmissionReason
}
export type ChangeEntry = {
  status: string
  sourceSha: string
  oldPath?: string
  newPath?: string
  included: boolean
  patch?: string
  patchStats?: { bytes: number; changedLines: number }
  reason?: OmissionReason
  oldOid: string | null
  newOid: string | null
  patchDigest: string | null
  deletedLines: { startLine: number; endLine: number }[]
  addedLines: { startLine: number; endLine: number }[]
  fullDeletedPath: string | null
  fullDeletedLines: { startLine: number; endLine: number }[]
  admission: PathAdmission[]
}
export type ContextManifest = {
  snapshot: Snapshot
  scope: ReviewScope | null
  fingerprintInput: ReviewFingerprintInput | null
  status: "complete" | "partial"
  limits: ReviewLimits
  files: FileEntry[]
  changes: ChangeEntry[]
  coverage: { includedPaths: string[]; excludedPaths: ExcludedPath[]; incompletePaths: IncompletePath[] }
  serviceContextDigest: ReturnType<typeof sha256Schema.parse> | null
  serviceContext?: ServiceContextCatalog
  policyDiagnostics: string[]
  instructions?: { sourceSha: string; path: string; text: string }
}

type TreeFile = { mode: string; oid: string; bytes: number }
type Tree = Map<string, TreeFile>
type GitChange = { status: string; oldPath?: string; newPath?: string }

const decoder = new TextDecoder("utf-8", { fatal: true })
const comparePath = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0
export const productReviewConfigPath = fileURLToPath(new URL("../review.config.json", import.meta.url))

function git(repo: string, args: string[], deadline: number, env?: Record<string, string>): Uint8Array {
  // Bun requires an integer timeout, and epoch deadline arithmetic can produce fractions from a
  // real monotonic budget, so the process boundary converts to a whole millisecond count.
  const timeout = Math.floor(deadline - Date.now())
  if (timeout <= 0) throw new Error("review exceeded the run deadline during preparation")
  const result = Bun.spawnSync(["git", ...gitHardening, "-C", repo, ...args], { stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL", env: hardenedGitEnvironment(env) })
  if (result.exitedDueToTimeout) throw new Error("Git command exceeded the remaining review deadline")
  if (result.exitCode !== 0) {
    const message = new TextDecoder().decode(result.stderr).trim()
    throw new Error(`git ${args[0]} failed: ${message || `exit ${result.exitCode}`}`)
  }
  return result.stdout
}

function gitText(repo: string, args: string[], deadline: number, env?: Record<string, string>): string {
  return decoder.decode(git(repo, args, deadline, env)).trim()
}

function resolveCommit(repo: string, ref: string, deadline: number, env?: Record<string, string>): string {
  if (!ref || ref.startsWith("-")) throw new Error("base and head must be Git revisions")
  return gitText(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], deadline, env)
}

function nulFields(bytes: Uint8Array): string[] {
  const fields = decoder.decode(bytes).split("\0")
  if (fields.pop() !== "") throw new Error("invalid NUL-terminated Git output")
  return fields
}

function tree(repo: string, sha: string, deadline: number, env?: Record<string, string>): Tree {
  const result: Tree = new Map()
  for (const row of nulFields(git(repo, ["ls-tree", "-r", "-l", "-z", "--full-tree", sha], deadline, env))) {
    const tab = row.indexOf("\t")
    const match = /^(\d{6}) +(blob|commit) +([0-9a-f]{40,64}) +(\d+|-)$/u.exec(row.slice(0, tab))
    if (tab < 0 || !match) throw new Error("invalid Git tree entry")
    result.set(row.slice(tab + 1), { mode: match[1]!, oid: match[3]!, bytes: match[4] === "-" ? 0 : Number(match[4]) })
  }
  return result
}

function changes(repo: string, from: string, to: string, deadline: number, env?: Record<string, string>): GitChange[] {
  return parseGitChanges(git(repo, ["diff", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv", from, to], deadline, env))
}
export function parseGitChanges(bytes: Uint8Array): GitChange[] {
  const fields = nulFields(bytes), result: GitChange[] = []
  let index = 0
  const path = () => { const value = fields[index++]; if (!value) throw new Error("invalid Git change path framing"); return value }
  while (index < fields.length) {
    const status = fields[index++]!
    if (/^[RC]\d+$/u.test(status)) result.push({ status, oldPath: path(), newPath: path() })
    else if (status === "D") result.push({ status, oldPath: path() })
    else if (status === "A") result.push({ status, newPath: path() })
    else if (status === "M" || status === "T") { const value = path(); result.push({ status, oldPath: value, newPath: value }) }
    else throw new Error(`unsupported Git change status: ${status}`)
  }
  return result
}

export async function readBaseAttributes(input: { repo: string; baseSha: string; paths: string[]; parent: string; deadline: number; env?: Record<string, string> }): Promise<{ attributes: CoveragePolicy["attributes"]; diagnostics: string[] }> {
  const { repo, baseSha, paths, parent, deadline, env } = input
  const attributes = new Map<string, ("linguist-generated" | "linguist-vendored")[]>(), diagnostics: string[] = []
  if (await gitBatchFraming({ repo, deadline, env }) === "newline") diagnostics.push("base-attributes-unavailable: Git lacks check-attr --source; attribute exclusions disabled")
  else {
    const isolated = await mkdtemp(join(parent, ".review-attributes-"))
    try {
      git(isolated, ["init", "--bare", "--quiet", ...(baseSha.length === 64 ? ["--object-format=sha256"] : [])], deadline, env)
      const objectDirectory = gitText(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], deadline, env)
      const attrEnv = { ...hardenedGitEnvironment(env), GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDirectory }
      for (let offset = 0; offset < paths.length; offset += 128) {
        const safePaths = paths.slice(offset, offset + 128).filter((path) => relativePathSchema.safeParse(path).success)
        if (!safePaths.length) continue
        const fields = nulFields(git(isolated, ["check-attr", `--source=${baseSha}`, "-z", "linguist-generated", "linguist-vendored", "--", ...safePaths], deadline, attrEnv))
        if (fields.length !== safePaths.length * 6) throw new Error("invalid base attribute framing")
        for (let index = 0; index < fields.length; index += 3) {
          const path = fields[index]!, name = fields[index + 1], value = fields[index + 2]
          if (!safePaths.includes(path) || name !== "linguist-generated" && name !== "linguist-vendored") throw new Error("unexpected base attribute source")
          if (value === "set" || value === "true") attributes.set(path, [...attributes.get(path) ?? [], name])
        }
      }
    } finally { await rm(isolated, { recursive: true, force: true }) }
  }
  return { attributes, diagnostics }
}

export function changedIntervals(patch: string, side: "old" | "new"): { startLine: number; endLine: number }[] {
  const result: { startLine: number; endLine: number }[] = []
  let oldLine = 0, newLine = 0, inHunk = false
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line)
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inHunk = true; continue }
    if (!inHunk || line.startsWith("\\") || line === "") continue
    const changed = side === "old" ? line.startsWith("-") : line.startsWith("+")
    const number = side === "old" ? oldLine : newLine
    if (changed) {
      const previous = result.at(-1)
      if (previous && previous.endLine + 1 === number) previous.endLine = number
      else result.push({ startLine: number, endLine: number })
    }
    if (!line.startsWith("+")) oldLine++
    if (!line.startsWith("-")) newLine++
  }
  return result
}

function patchText(repo: string, from: string, to: string, change: GitChange, deadline: number, env?: Record<string, string>): string {
  const paths = [change.oldPath, change.newPath].filter((path): path is string => path !== undefined)
  const literalPaths = paths.map((path) => `:(literal)${path}`)
  return decoder.decode(git(repo, ["diff", "-M", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", from, to, "--", ...literalPaths], deadline, env))
}

export async function loadReviewLimits(): Promise<ReviewLimits> {
  return parseReviewConfiguration(JSON.parse(await readFile(productReviewConfigPath, "utf-8")))
}

export type ScopePreparationOptions = {
  checkpoint: CompleteCheckpoint | null
  rebuildReceiptPresent: boolean
  fingerprint: Omit<ReviewFingerprintInput, "baseRulesDigest" | "serviceContextDigest">
  requiredPaths: string[]
}
export type PrepareContextOptions = {
  discoveryFromSha?: string
  gitEnvironment?: Record<string, string>
  signal?: AbortSignal
  scope?: ScopePreparationOptions
  includeSupportingFiles?: boolean
}

// Analysis reads fixed Git objects and base attributes, but never creates an output
// directory. Material is bounded by the same snapshot and patch budgets as export.
export async function analyzeContext(input: Omit<ReviewInput, "out">, requestedLimits?: ReviewLimits, deadline = Date.now() + 600_000, options?: PrepareContextOptions): Promise<{
  manifest: ContextManifest
  materialFiles: ReadonlyMap<string, string>
  serviceContext: ServiceContext | null
  reservedServiceContextPaths: ReadonlySet<string>
}> {
  const limits = reviewLimitsSchema.parse(requestedLimits ?? await loadReviewLimits())
  const gitEnv = options?.gitEnvironment
  const includeSupportingFiles = options?.includeSupportingFiles !== false
  const repo = await realpath(input.repo)
  if (!(await stat(repo)).isDirectory()) throw new Error("repo must be a directory")
  const baseSha = resolveCommit(repo, input.base, deadline, gitEnv)
  const headSha = resolveCommit(repo, input.head, deadline, gitEnv)
  const mergeBaseSha = gitText(repo, ["merge-base", baseSha, headSha], deadline, gitEnv)
  const snapshot = parseSnapshot({ baseSha, headSha, mergeBaseSha })
  const baseTree = tree(repo, mergeBaseSha, deadline, gitEnv)
  const inputBaseTree = baseSha === mergeBaseSha ? baseTree : tree(repo, baseSha, deadline, gitEnv)
  const headTree = tree(repo, headSha, deadline, gitEnv)
  const reviewFile = inputBaseTree.get("REVIEW.md")
  const rulesBlobs = reviewFile && reviewFile.mode === "100644" && reviewFile.bytes <= 16 * 1024
    ? await readGitBlobs({ repo, objects: [reviewFile], maxBytes: 16 * 1024, deadline, env: gitEnv, signal: options?.signal }) : new Map<string, Uint8Array>()
  const baseRules = reviewFile !== undefined && reviewFile.mode === "100644" && reviewFile.bytes <= 16 * 1024
    ? decodeTextBlob(rulesBlobs.get(reviewFile.oid)!)
    : undefined
  const baseRulesDigest = baseRules === undefined ? null : sha256Schema.parse(createHash("sha256").update(baseRules).digest("hex"))
  const serviceContext = await readBaseServiceContext({ repo, baseSha, deadline, env: gitEnv, signal: options?.signal })
  const serviceContextDigest = serviceContext?.bundleDigest ?? null
  let scope: ReviewScope | null = null
  let fingerprintInput: ReviewFingerprintInput | null = null
  if (options?.scope !== undefined) {
    fingerprintInput = { ...options.scope.fingerprint, baseRulesDigest, serviceContextDigest }
    const fingerprint = createReviewFingerprint(fingerprintInput)
    const checkpointHead = options.scope.checkpoint?.snapshot.headSha
    let historyAvailable = false
    let checkpointIsAncestor = false
    if (checkpointHead !== undefined) {
      try {
        const available = gitText(repo, ["rev-parse", "--verify", "--end-of-options", `${checkpointHead}^{commit}`], deadline, gitEnv)
        historyAvailable = available === checkpointHead
        if (historyAvailable) {
          try { checkpointIsAncestor = gitText(repo, ["merge-base", checkpointHead, headSha], deadline, gitEnv) === checkpointHead }
          catch { checkpointIsAncestor = false }
        }
      } catch {
        historyAvailable = false
      }
    }
    scope = selectReviewScope({ baseSha, headSha, mergeBaseSha, checkpoint: options.scope.checkpoint,
      rebuildReceiptPresent: options.scope.rebuildReceiptPresent, historyAvailable, checkpointIsAncestor, reviewFingerprint: fingerprint })
  }
  const discoveryFrom = options?.discoveryFromSha ?? scope?.fromSha ?? mergeBaseSha
  const changed = changes(repo, discoveryFrom, headSha, deadline, gitEnv)
  const fullChanges = discoveryFrom === mergeBaseSha ? changed : changes(repo, mergeBaseSha, headSha, deadline, gitEnv)
  const checkpointChanges = discoveryFrom === mergeBaseSha ? [] : changes(repo, mergeBaseSha, discoveryFrom, deadline, gitEnv)
  const renamePeers = new Map<string, Set<string>>()
  for (const { status, oldPath, newPath } of [...changed, ...fullChanges, ...checkpointChanges]) {
    if (!/^[RC]/u.test(status) || oldPath === undefined || newPath === undefined) continue
    for (const [path, peer] of [[oldPath, newPath], [newPath, oldPath]] as const) {
      if (!renamePeers.has(path)) renamePeers.set(path, new Set())
      renamePeers.get(path)!.add(peer)
    }
  }
  const reservedServiceContextPaths = new Set([...renamePeers.keys()].filter(isServiceContextPath))
  for (const path of reservedServiceContextPaths) for (const peer of renamePeers.get(path) ?? []) reservedServiceContextPaths.add(peer)
  const fullByHead = new Map(fullChanges.filter(({ newPath }) => newPath !== undefined).map((change) => [change.newPath!, change]))
  const checkpointOrigins = new Map(checkpointChanges.filter(({ status, oldPath, newPath }) => status.startsWith("R") && oldPath && newPath).map((change) => [change.newPath!, change.oldPath!]))
  const fullDeletedPathFor = (change: GitChange): string | null => {
    const full = change.newPath ? fullByHead.get(change.newPath) : undefined
    const oldPath = full?.oldPath ?? (change.oldPath ? checkpointOrigins.get(change.oldPath) ?? change.oldPath : undefined)
    return oldPath && baseTree.has(oldPath) ? oldPath : null
  }
  const patchBaseTree = discoveryFrom !== mergeBaseSha ? tree(repo, discoveryFrom, deadline, gitEnv) : baseTree
  const allPaths = [...new Set([...inputBaseTree.keys(), ...baseTree.keys(), ...headTree.keys()])]
  const { attributes, diagnostics: policyDiagnostics } = await readBaseAttributes({ repo, baseSha, paths: allPaths, parent: tmpdir(), deadline, env: gitEnv })
  const baseConfiguration = inputBaseTree.get("review.config.json")
  let migrationRoots: string[] = []
  if (baseConfiguration && ["100644", "100755"].includes(baseConfiguration.mode) && baseConfiguration.bytes <= 65_536) {
    const bytes = (await readGitBlobs({ repo, objects: [baseConfiguration], maxBytes: 65_536, deadline, env: gitEnv, signal: options?.signal })).get(baseConfiguration.oid)!
    migrationRoots = parseMigrationRoots(decodeTextBlob(bytes))
  }
  const policy: CoveragePolicy = { baseSha, paths: allPaths, attributes, migrationRoots, reservedServiceContextPaths }
  const classifier = createCoverageClassifier(policy)
  const admissions = new Map<string, PathAdmission>()
  const admission = (path: string) => admissions.get(path) ?? classifier(path)
  const changedPaths = new Set(changed.flatMap(({ oldPath, newPath }) => [oldPath, newPath].filter((path): path is string => path !== undefined)))
  const candidateOrder = new Set(changedPaths)
  if (includeSupportingFiles) {
    for (const path of options?.scope?.requiredPaths ?? []) candidateOrder.add(path)
    for (const path of allPaths.sort(comparePath)) candidateOrder.add(path)
  } else {
    for (const change of changed) {
      const path = fullDeletedPathFor(change)
      if (path !== null) candidateOrder.add(path)
    }
  }
  const queued = new Map<string, TreeFile>()
  // Read ahead in bounded windows. Advancing a window discards its cache rather
  // than treating bytes inspected for admission as persisted snapshot bytes.
  const readCap = 2 * limits.maxSnapshotBytes
  for (const path of includeSupportingFiles ? candidateOrder : changedPaths) {
    const decision = admission(path)
    if (decision.kind === "incomplete" || decision.kind === "excluded" && (decision.exclusion.source === "security" || !/\.(?:ya?ml|json)$/u.test(path))) continue
    for (const source of [baseTree, headTree, patchBaseTree]) {
      const file = source.get(path)
      if (!file || !["100644", "100755"].includes(file.mode) || file.bytes > limits.maxSnapshotBytes || queued.has(file.oid)) continue
      queued.set(file.oid, file)
    }
  }
  let blobs = new Map<string, Uint8Array>()
  const pending = new Map(queued)
  let reading = Promise.resolve()
  async function textBlob(file: TreeFile): Promise<string | undefined> {
    let content: Uint8Array | undefined
    const operation = reading.then(async () => {
      content = blobs.get(file.oid)
      if (content !== undefined) return
      const objects = new Map([[file.oid, file]])
      let bytes = file.bytes
      pending.delete(file.oid)
      for (const [oid, candidate] of pending) {
        if (bytes + candidate.bytes > readCap) break
        objects.set(oid, candidate); bytes += candidate.bytes; pending.delete(oid)
      }
      blobs.clear()
      blobs = await readGitBlobs({ repo, objects: [...objects.values()], maxBytes: readCap, deadline, env: gitEnv, signal: options?.signal })
      content = blobs.get(file.oid)
    })
    reading = operation
    await operation
    return content === undefined ? undefined : decodeTextBlob(content)
  }
  for (const path of candidateOrder) {
    let decision = classifier(path)
    if (decision.kind === "excluded" && decision.exclusion.source !== "security" && /\.(?:ya?ml|json)$/u.test(path) && !decision.forceRules.length) {
      for (const source of [headTree, patchBaseTree, baseTree]) {
        const file = source.get(path)
        if (!file || !["100644", "100755"].includes(file.mode) || file.bytes > limits.maxSnapshotBytes) continue
        const content = await textBlob(file)
        if (content === undefined) continue
        decision = classifier(path, content.slice(0, 65_536))
        if (decision.kind === "admitted") break
      }
    }
    admissions.set(path, decision)
  }
  const changedAdmission = new Map<string, PathAdmission>()
  for (const change of changed) {
    const paths = [...new Set([change.oldPath, change.newPath].filter((path): path is string => path !== undefined))]
    const decisions = paths.map((path) => ({ path, decision: admission(path) }))
    if (decisions.some(({ decision }) => decision.kind === "admitted")) {
      for (const { path, decision } of decisions) if (decision.kind === "excluded" && decision.exclusion.source !== "security") changedAdmission.set(path, { kind: "admitted", forceRules: [...decision.forceRules, "force.rename-peer"], noiseRules: decision.noiseRules })
    }
  }
  const effectiveAdmission = (path: string) => changedAdmission.get(path) ?? admission(path)
  const effectiveReason = (path: string): OmissionReason | undefined => {
    const result = effectiveAdmission(path)
    return result.kind === "excluded" ? "excluded-path" : result.kind === "incomplete" ? result.incomplete.reason === "unsafe-path" ? "unsafe-path" : "security-policy" : undefined
  }
  const files: FileEntry[] = []
  const fileEntries = new Map<string, FileEntry>()
  for (const [side, source] of [["merge-base", baseTree], ["head", headTree]] as const) {
    for (const [path, blob] of source) {
      const entry: FileEntry = { side, path, mode: blob.mode, oid: blob.oid, bytes: blob.bytes, included: false }
      files.push(entry)
      fileEntries.set(`${side}\0${path}`, entry)
    }
  }
  files.sort((a, b) => comparePath(a.path, b.path) || comparePath(a.side, b.side))

  const materialFiles = new Map<string, string>()
  let snapshotBytes = 0
  let patchBytes = 0
  let changedFiles = 0
  const included = new Set<string>()
  const incomplete = new Map<string, IncompletePath>()
  const excluded = new Map<string, ExcludedPath>()
  function omit(path: string, reason: IncompletePath["reason"]): void { excluded.delete(path); incomplete.set(path, { path, reason }) }
  function exclude(path: string): void { const result = admission(path); if (result.kind === "excluded" && !incomplete.has(path)) excluded.set(path, result.exclusion) }
  const written = new Set<string>()

  function addFile(side: "merge-base" | "head", path: string, content: string): void {
    const relative = `${side}/${path}`
    if (written.has(relative)) return
    materialFiles.set(relative, content)
    written.add(relative)
    fileEntries.get(`${side}\0${path}`)!.included = true
    snapshotBytes += Buffer.byteLength(content)
    included.add(path)
  }

  async function assess(side: "merge-base" | "head", path: string): Promise<{ content?: string; reason?: OmissionReason }> {
    const excluded = effectiveReason(path)
    if (excluded) return { reason: excluded }
    const blob = (side === "merge-base" ? baseTree : headTree).get(path)!
    if (blob.mode !== "100644" && blob.mode !== "100755") return { reason: "non-regular" }
    if (blob.bytes > limits.maxSnapshotBytes) return { reason: "snapshot-limit" }
    const content = await textBlob(blob)
    if (content === undefined) return { reason: "non-text" }
    return { content }
  }

  const manifestChanges: ChangeEntry[] = []
  for (const [index, change] of changed.entries()) {
    const entry: ChangeEntry = { ...change, sourceSha: discoveryFrom, included: false,
      oldOid: patchBaseTree.get(change.oldPath ?? change.newPath ?? "")?.oid ?? null,
      newOid: headTree.get(change.newPath ?? "")?.oid ?? null,
      patchDigest: null, deletedLines: [], addedLines: [], fullDeletedPath: fullDeletedPathFor(change), fullDeletedLines: [],
      admission: [...new Set([change.oldPath, change.newPath].filter((path): path is string => path !== undefined))].map(effectiveAdmission),
    }
    manifestChanges.push(entry)
    const sides = [
      ...(entry.fullDeletedPath ? [{ side: "merge-base" as const, path: entry.fullDeletedPath }] : []),
      ...(change.newPath ? [{ side: "head" as const, path: change.newPath }] : []),
    ].filter(({ side, path }) => fileEntries.has(`${side}\0${path}`))
    const assessed = await Promise.all(sides.map(async ({ side, path }) => ({ side, path, ...await assess(side, path) })))
    const patchPaths = [change.oldPath, change.newPath].filter((path): path is string => path !== undefined)
    const patchFiles = change.oldPath !== undefined ? [patchBaseTree.get(change.oldPath)] :
      change.status !== "A" && change.newPath !== undefined ? [patchBaseTree.get(change.newPath)] : []
    const patchTexts = await Promise.all(patchFiles.map((file) => patchPaths.some((path) => effectiveReason(path) !== undefined) ? undefined : file !== undefined && ["100644", "100755"].includes(file.mode) && file.bytes <= limits.maxSnapshotBytes ? textBlob(file) : undefined))
    const patchSourceReason: OmissionReason | undefined = patchFiles.some((file) => file !== undefined && !["100644", "100755"].includes(file.mode)) ? "non-regular"
      : patchFiles.some((file) => file !== undefined && file.bytes > limits.maxSnapshotBytes) ? "snapshot-limit"
      : patchFiles.some((file, index) => file !== undefined && patchTexts[index] === undefined) ? "non-text" : undefined
    const pathReasons = patchPaths.map(effectiveReason)
    const securityBlocked = patchPaths.some((path) => { const decision = effectiveAdmission(path); return decision.kind === "incomplete" || decision.kind === "excluded" && decision.exclusion.source === "security" })
    const pathBlock = pathReasons.find((reason) => reason === "unsafe-path" || reason === "security-policy") ?? (securityBlocked && pathReasons.some((reason) => reason === undefined) ? "security-policy" : pathReasons.find((reason) => reason !== undefined))
    const reason = pathBlock ?? patchSourceReason ?? assessed.find((item) => item.reason)?.reason
    if (reason || changedFiles >= limits.maxChangedFiles) {
      entry.reason = reason ?? "changed-file-limit"
    } else {
      const patch = patchText(repo, entry.sourceSha, headSha, change, deadline, gitEnv)
      entry.patchDigest = createHash("sha256").update(patch).digest("hex")
      entry.deletedLines = changedIntervals(patch, "old")
      entry.addedLines = changedIntervals(patch, "new")
      entry.fullDeletedLines = entry.fullDeletedPath === null ? [] : changedIntervals(entry.sourceSha === mergeBaseSha ? patch : patchText(repo, mergeBaseSha, headSha, { status: change.status, oldPath: entry.fullDeletedPath, newPath: change.newPath }, deadline, gitEnv), "old")
      const bytes = Buffer.byteLength(patch)
      const additional = assessed.filter(({ side, path }) => !written.has(`${side}/${path}`))
        .reduce((total, item) => total + Buffer.byteLength(item.content!), 0)
      if (patchBytes + bytes > limits.maxPatchBytes) entry.reason = "patch-limit"
      else if (snapshotBytes + additional > limits.maxSnapshotBytes) entry.reason = "snapshot-limit"
      else {
        const patchName = `${String(index + 1).padStart(4, "0")}.patch`
        materialFiles.set(`patches/${patchName}`, patch)
        for (const item of assessed) addFile(item.side, item.path, item.content!)
        entry.included = true
        entry.patch = `material/patches/${patchName}`
        if ([change.oldPath, change.newPath].some((path) => path?.split("/").at(-1) === ".gitattributes") && patch.split("\n").some((line) => line.startsWith("+") && !line.startsWith("+++") && /linguist-(?:generated|vendored)(?:=true)?(?:\s|$)/u.test(line))) policyDiagnostics.push(`head-attribute-downgrade: ${change.newPath ?? change.oldPath}`)
        entry.patchStats = { bytes, changedLines: patch.split("\n").filter((line) => /^[+-]/u.test(line) && !/^(?:--- |\+\+\+ )/u.test(line)).length }
        patchBytes += bytes
        changedFiles++
      }
    }
    if (!entry.included) {
      for (const path of patchPaths) {
        if (entry.reason === "excluded-path") exclude(path)
        else omit(path, entry.reason ?? "unfinished")
      }
      for (const item of assessed) fileEntries.get(`${item.side}\0${item.path}`)!.reason = entry.reason
    }
  }

  if (includeSupportingFiles) {
    const directories = new Set([...changedPaths].map(dirname))
    const moduleFor = (path: string) => {
      const parts = path.split("/").slice(0, -1)
      const source = parts.indexOf("src")
      return parts.slice(0, source < 0 ? 1 : source + 1).join("/")
    }
    const modules = new Set([...changedPaths].map(moduleFor).filter(Boolean))
    const renames = new Map(changed.filter((change) => change.oldPath !== undefined && change.newPath !== undefined)
      .map(({ oldPath, newPath }) => [oldPath!, newPath!]))
    const requiredPaths = (options?.scope?.requiredPaths ?? []).map((path) => renames.get(path) ?? path)
    const missingRequiredPaths = requiredPaths.filter((path) => !headTree.has(path))
    for (const path of missingRequiredPaths) omit(path, "missing-required")
    const requiredSet = new Set(requiredPaths.filter((path) => headTree.has(path)))
    const supportingPaths = [...new Set([...baseTree.keys(), ...headTree.keys()])]
      .filter((path) => requiredSet.has(path) || !changedPaths.has(path))
    const checkPreparation = () => {
      options?.signal?.throwIfAborted()
      if (Date.now() >= deadline) throw new Error("review exceeded the run deadline during preparation")
    }
    const names = new Set<string>()
    for (const change of manifestChanges) {
      if (!change.included) continue
      const base = change.fullDeletedPath ?? change.oldPath ?? change.newPath
      for (const [side, path, ranges] of [["head", change.newPath, change.addedLines], ["merge-base", base, change.fullDeletedLines]] as const) {
        if (!path) continue
        const content = materialFiles.get(side + "/" + path)
        if (content !== undefined) for (const name of changedIdentifiers(path, content, ranges, checkPreparation)) names.add(name)
      }
    }
    const compareSupportPath = (a: string, b: string) =>
      Number(requiredSet.has(b)) - Number(requiredSet.has(a)) || Number(directories.has(dirname(b))) - Number(directories.has(dirname(a))) ||
      Number(modules.has(moduleFor(b))) - Number(modules.has(moduleFor(a))) || comparePath(a, b)
    supportingPaths.sort(compareSupportPath)
    const evidenceRank = new Set<string>()
    if (names.size) {
      const evidence = createEvidenceIndex(names)
      const probe = new Map<string, { file: TreeFile; paths: string[] }>()
      let probeBytes = 0
      const probeLimit = Math.min(readCap, 64 * 1024 * 1024)
      for (const path of supportingPaths) {
        checkPreparation()
        if (!supportsLexicalEvidence(path) || effectiveReason(path)) continue
        const file = headTree.get(path) ?? baseTree.get(path)
        if (!file || !["100644", "100755"].includes(file.mode) || file.bytes > limits.maxSnapshotBytes) continue
        if (probeBytes + file.bytes > probeLimit) continue
        probeBytes += file.bytes
        const prior = probe.get(file.oid)
        if (prior) prior.paths.push(path)
        else probe.set(file.oid, { file, paths: [path] })
      }
      const inspected = await readGitBlobs({ repo, objects: [...probe.values()].map(({ file }) => file), maxBytes: probeLimit, deadline, env: gitEnv, signal: options?.signal })
      for (const [oid, { paths }] of probe) {
        checkPreparation()
        const content = decodeTextBlob(inspected.get(oid)!)
        if (content !== undefined) for (const path of paths) evidence.addSource(headTree.has(path) ? "head" : "merge-base", path, content, checkPreparation)
      }
      for (const { path } of evidence.find(names)) evidenceRank.add(path)
    }
    supportingPaths.sort((a, b) => Number(requiredSet.has(b)) - Number(requiredSet.has(a)) ||
      Number(evidenceRank.has(b)) - Number(evidenceRank.has(a)) || compareSupportPath(a, b))
    for (const path of supportingPaths) {
      checkPreparation()
      const sides = requiredSet.has(path) ? (["head"] as const) : (["merge-base", "head"] as const)
      const assessed = await Promise.all(sides
        .filter((side) => fileEntries.has(`${side}\0${path}`))
        .map(async (side) => ({ side, path, ...await assess(side, path) })))
      const reason = assessed.find((item) => item.reason)?.reason
      if (reason) {
        for (const item of assessed) fileEntries.get(`${item.side}\0${path}`)!.reason = reason
        if (reason === "snapshot-limit" || requiredSet.has(path)) omit(path, reason === "excluded-path" ? "security-policy" : reason)
        continue
      }
      const additional = assessed.filter(({ side, path }) => !written.has(`${side}/${path}`))
        .reduce((total, item) => total + Buffer.byteLength(item.content!), 0)
      if (snapshotBytes + additional > limits.maxSnapshotBytes) {
        for (const item of assessed) fileEntries.get(`${item.side}\0${path}`)!.reason = "snapshot-limit"
        omit(path, "snapshot-limit")
        continue
      }
      for (const item of assessed) addFile(item.side, path, item.content!)
    }
  }

  let instructions: ContextManifest["instructions"]
  if (reviewFile) {
    if (baseRules !== undefined) instructions = { sourceSha: baseSha, path: "REVIEW.md", text: baseRules }
    if (!instructions) omit("REVIEW.md", "non-text")
  }
  const manifest: ContextManifest = {
    snapshot,
    scope,
    fingerprintInput,
    status: incomplete.size ? "partial" : "complete",
    limits,
    files,
    changes: manifestChanges,
    coverage: { includedPaths: [...included].sort(comparePath), excludedPaths: [...excluded.values()].sort((a, b) => comparePath(a.path, b.path)), incompletePaths: [...incomplete.values()].sort((a, b) => comparePath(a.path, b.path)) },
    serviceContextDigest,
    ...(serviceContext === null ? {} : { serviceContext: serviceContextCatalog(serviceContext) }),
    policyDiagnostics,
    ...(instructions ? { instructions } : {}),
  }
  options?.signal?.throwIfAborted()
  if (Date.now() >= deadline) throw new Error("review exceeded the run deadline during preparation")
  if (serviceContext !== null) {
    for (const source of serviceContext.sources) materialFiles.set(serviceSourcePath(source.sourceId), source.text)
  }
  return { manifest, materialFiles, serviceContext, reservedServiceContextPaths }
}

export async function prepareContext(input: ReviewInput, requestedLimits?: ReviewLimits, deadline = Date.now() + 600_000, options?: PrepareContextOptions): Promise<ContextManifest> {
  const repo = await realpath(input.repo)
  const requestedOut = resolve(input.out)
  const out = join(await realpath(dirname(requestedOut)), basename(requestedOut))
  if (out === repo || out.startsWith(`${repo}${sep}`)) throw new Error("out must be outside the repository")
  if (await lstat(out).then(() => true, () => false)) throw new Error("out must be a new directory")
  const { manifest, materialFiles } = await analyzeContext(input, requestedLimits, deadline, options)
  const staging = await mkdtemp(join(dirname(out), ".review-material-"))
  let committed = false
  try {
    const material = join(staging, "material")
    for (const directory of ["merge-base", "head", "patches"]) await mkdir(join(material, directory), { recursive: true })
    for (const [relative, content] of materialFiles) {
      const target = resolve(material, relative)
      if (!target.startsWith(material + sep)) throw new Error("material path escapes the prepared root")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, { flag: "wx", mode: 0o444 })
      await chmod(target, 0o444)
    }
    await writeFile(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" })
    options?.signal?.throwIfAborted()
    if (Date.now() >= deadline) throw new Error("review exceeded the run deadline during preparation")
    renameSync(staging, out)
    committed = true
    return manifest
  } finally {
    if (!committed) await rm(staging, { recursive: true, force: true })
  }
}
