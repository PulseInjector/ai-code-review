import { renameSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"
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

export type ReviewLimits = z.infer<typeof reviewLimitsSchema>
export type ReviewInput = { repo: string; base: string; head: string; out: string }
export type OmissionReason = "unsafe-path" | "excluded-path" | "non-text" | "non-regular" | "changed-file-limit" | "patch-limit" | "snapshot-limit"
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
}
export type ContextManifest = {
  snapshot: Snapshot
  scope: ReviewScope | null
  fingerprintInput: ReviewFingerprintInput | null
  status: "complete" | "partial"
  limits: ReviewLimits
  files: FileEntry[]
  changes: ChangeEntry[]
  coverage: { includedPaths: string[]; omittedPaths: string[] }
  instructions?: { sourceSha: string; path: string; text: string }
}

type TreeFile = { mode: string; oid: string; bytes: number }
type Tree = Map<string, TreeFile>
type GitChange = { status: string; oldPath?: string; newPath?: string }

const decoder = new TextDecoder("utf-8", { fatal: true })
const pathSegment = (path: string) => path.split("/")
const comparePath = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0
export const productReviewConfigPath = fileURLToPath(new URL("../review.config.json", import.meta.url))

function git(repo: string, args: string[], deadline: number, env?: Record<string, string>): Uint8Array {
  // Bun requires an integer timeout, and epoch deadline arithmetic can produce fractions from a
  // real monotonic budget, so the process boundary converts to a whole millisecond count.
  const timeout = Math.floor(deadline - Date.now())
  if (timeout <= 0) throw new Error("review exceeded the run deadline during preparation")
  const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL", ...(env !== undefined ? { env } : {}) })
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
  const fields = nulFields(git(repo, ["diff", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv", from, to], deadline, env))
  const result: GitChange[] = []
  for (let i = 0; i < fields.length;) {
    const status = fields[i++]!
    if (/^[RC]\d+$/u.test(status)) {
      result.push({ status, oldPath: fields[i++]!, newPath: fields[i++]! })
    } else if (status === "D") {
      result.push({ status, oldPath: fields[i++]! })
    } else if (/^[AMT]$/u.test(status)) {
      result.push({ status, newPath: fields[i++]! })
    } else {
      throw new Error(`unsupported Git change status: ${status}`)
    }
  }
  return result
}

function pathReason(path: string): OmissionReason | undefined {
  if (!relativePathSchema.safeParse(path).success || pathSegment(path).some((segment) => segment === ".git")) return "unsafe-path"
  const segments = pathSegment(path)
  if (segments.some((segment) => [".opencode", ".agents", ".claude", "node_modules", "runs"].includes(segment))) return "excluded-path"
  const name = basename(path).toLowerCase()
  if (name === "agents.md" || name === "review.md" || name === ".env" || name.startsWith(".env.") ||
    /(?:^|[._-])(secret|secrets|credential|credentials|token|private)(?:[._-]|$)/u.test(name) ||
    /\.(?:pem|key|p12|pfx|keystore|jks)$/u.test(name) || name === "id_rsa" || name === "id_ed25519") return "excluded-path"
  return undefined
}

function textBlob(repo: string, file: TreeFile, deadline: number, env?: Record<string, string>): string | undefined {
  if (file.mode !== "100644" && file.mode !== "100755") return undefined
  const bytes = git(repo, ["cat-file", "blob", file.oid], deadline, env)
  if (bytes.includes(0)) return undefined
  try {
    const content = decoder.decode(bytes)
    return /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(content) ? undefined : content
  } catch { return undefined }
}

function patchText(repo: string, from: string, to: string, change: GitChange, deadline: number, env?: Record<string, string>): string {
  const paths = [change.oldPath, change.newPath].filter((path): path is string => path !== undefined)
  const literalPaths = paths.map((path) => `:(literal)${path}`)
  return decoder.decode(git(repo, ["diff", "-M", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", from, to, "--", ...literalPaths], deadline, env))
}

export async function loadReviewLimits(): Promise<ReviewLimits> {
  return reviewLimitsSchema.parse(JSON.parse(await readFile(productReviewConfigPath, "utf-8")))
}

export type ScopePreparationOptions = {
  checkpoint: CompleteCheckpoint | null
  rebuildReceiptPresent: boolean
  fingerprint: Omit<ReviewFingerprintInput, "baseRulesDigest">
  requiredPaths: string[]
}
export type PrepareContextOptions = { gitEnvironment?: Record<string, string>; signal?: AbortSignal; scope?: ScopePreparationOptions }

export async function prepareContext(input: ReviewInput, requestedLimits?: ReviewLimits, deadline = Date.now() + 600_000, options?: PrepareContextOptions): Promise<ContextManifest> {
  const limits = reviewLimitsSchema.parse(requestedLimits ?? await loadReviewLimits())
  const gitEnv = options?.gitEnvironment
  const repo = await realpath(input.repo)
  if (!(await stat(repo)).isDirectory()) throw new Error("repo must be a directory")
  const requestedOut = resolve(input.out)
  const out = join(await realpath(dirname(requestedOut)), basename(requestedOut))
  if (out === repo || out.startsWith(`${repo}${sep}`)) throw new Error("out must be outside the repository")
  if (await lstat(out).then(() => true, () => false)) throw new Error("out must be a new directory")
  const baseSha = resolveCommit(repo, input.base, deadline, gitEnv)
  const headSha = resolveCommit(repo, input.head, deadline, gitEnv)
  const mergeBaseSha = gitText(repo, ["merge-base", baseSha, headSha], deadline, gitEnv)
  const snapshot = parseSnapshot({ baseSha, headSha, mergeBaseSha })
  const baseTree = tree(repo, mergeBaseSha, deadline, gitEnv)
  const inputBaseTree = baseSha === mergeBaseSha ? baseTree : tree(repo, baseSha, deadline, gitEnv)
  const headTree = tree(repo, headSha, deadline, gitEnv)
  const reviewFile = inputBaseTree.get("REVIEW.md")
  const baseRules = reviewFile !== undefined && reviewFile.mode === "100644" && reviewFile.bytes <= 16 * 1024
    ? textBlob(repo, reviewFile, deadline, gitEnv)
    : undefined
  const baseRulesDigest = baseRules === undefined ? null : sha256Schema.parse(createHash("sha256").update(baseRules).digest("hex"))
  let scope: ReviewScope | null = null
  let fingerprintInput: ReviewFingerprintInput | null = null
  if (options?.scope !== undefined) {
    fingerprintInput = { ...options.scope.fingerprint, baseRulesDigest }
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
  const changed = changes(repo, scope?.fromSha ?? mergeBaseSha, headSha, deadline, gitEnv)
  const patchBaseTree = scope !== null && scope.fromSha !== mergeBaseSha ? tree(repo, scope.fromSha, deadline, gitEnv) : baseTree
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

  const staging = await mkdtemp(join(dirname(out), ".review-material-"))
  let committed = false
  try {
    const material = join(staging, "material")
    await mkdir(join(material, "merge-base"), { recursive: true })
    await mkdir(join(material, "head"), { recursive: true })
    await mkdir(join(material, "patches"), { recursive: true })
    let snapshotBytes = 0
    let patchBytes = 0
    let changedFiles = 0
    const included = new Set<string>()
    const omitted = new Set<string>()
    const written = new Set<string>()

    async function addFile(side: "merge-base" | "head", path: string, content: string): Promise<void> {
      const relative = `${side}/${path}`
      if (written.has(relative)) return
      const target = join(material, relative)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, { flag: "wx", mode: 0o444 })
      await chmod(target, 0o444)
      written.add(relative)
      fileEntries.get(`${side}\0${path}`)!.included = true
      snapshotBytes += Buffer.byteLength(content)
      included.add(path)
    }

    function assess(side: "merge-base" | "head", path: string): { content?: string; reason?: OmissionReason } {
      const excluded = pathReason(path)
      if (excluded) return { reason: excluded }
      const blob = (side === "merge-base" ? baseTree : headTree).get(path)!
      if (blob.mode !== "100644" && blob.mode !== "100755") return { reason: "non-regular" }
      if (blob.bytes > limits.maxSnapshotBytes) return { reason: "snapshot-limit" }
      const content = textBlob(repo, blob, deadline, gitEnv)
      if (content === undefined) return { reason: "non-text" }
      return { content }
    }

    const manifestChanges: ChangeEntry[] = []
    const changedPaths = new Set(changed.flatMap(({ oldPath, newPath }) => [oldPath, newPath].filter((path): path is string => !!path)))
    for (const [index, change] of changed.entries()) {
      const entry: ChangeEntry = { ...change, sourceSha: scope?.fromSha ?? mergeBaseSha, included: false }
      manifestChanges.push(entry)
      const sides = [
        ...(change.oldPath ? [{ side: "merge-base" as const, path: change.oldPath }] :
          change.status !== "A" && change.newPath ? [{ side: "merge-base" as const, path: change.newPath }] : []),
        ...(change.newPath ? [{ side: "head" as const, path: change.newPath }] : []),
      ].filter(({ side, path }) => fileEntries.has(`${side}\0${path}`))
      const assessed = sides.map(({ side, path }) => ({ side, path, ...assess(side, path) }))
      const patchPaths = [change.oldPath, change.newPath].filter((path): path is string => path !== undefined)
      const patchFiles = change.oldPath !== undefined ? [patchBaseTree.get(change.oldPath)] :
        change.status !== "A" && change.newPath !== undefined ? [patchBaseTree.get(change.newPath)] : []
      const patchSourceReason: OmissionReason | undefined = patchFiles.some((file) => file !== undefined && !["100644", "100755"].includes(file.mode)) ? "non-regular"
        : patchFiles.some((file) => file !== undefined && file.bytes > limits.maxSnapshotBytes) ? "snapshot-limit"
        : patchFiles.some((file) => file !== undefined && textBlob(repo, file, deadline, gitEnv) === undefined) ? "non-text" : undefined
      const reason = patchPaths.map(pathReason).find((value) => value !== undefined) ?? patchSourceReason ?? assessed.find((item) => item.reason)?.reason
      if (reason || changedFiles >= limits.maxChangedFiles) {
        entry.reason = reason ?? "changed-file-limit"
      } else {
        const patch = patchText(repo, entry.sourceSha, headSha, change, deadline, gitEnv)
        const bytes = Buffer.byteLength(patch)
        const additional = assessed.filter(({ side, path }) => !written.has(`${side}/${path}`))
          .reduce((total, item) => total + Buffer.byteLength(item.content!), 0)
        if (patchBytes + bytes > limits.maxPatchBytes) entry.reason = "patch-limit"
        else if (snapshotBytes + additional > limits.maxSnapshotBytes) entry.reason = "snapshot-limit"
        else {
          const patchName = `${String(index + 1).padStart(4, "0")}.patch`
          await writeFile(join(material, "patches", patchName), patch, { flag: "wx", mode: 0o444 })
          await chmod(join(material, "patches", patchName), 0o444)
          for (const item of assessed) await addFile(item.side, item.path, item.content!)
          entry.included = true
          entry.patch = `material/patches/${patchName}`
          entry.patchStats = { bytes, changedLines: patch.split("\n").filter((line) => /^[+-]/u.test(line) && !/^(?:--- |\+\+\+ )/u.test(line)).length }
          patchBytes += bytes
          changedFiles++
        }
      }
      if (!entry.included) {
        for (const path of patchPaths) omitted.add(path)
        for (const item of assessed) fileEntries.get(`${item.side}\0${item.path}`)!.reason = entry.reason
      }
    }

    const directories = new Set([...changedPaths].map((path) => dirname(path)))
    const renames = new Map(changed.filter((change) => change.oldPath !== undefined && change.newPath !== undefined)
      .map(({ oldPath, newPath }) => [oldPath!, newPath!]))
    const requiredPaths = (options?.scope?.requiredPaths ?? []).map((path) => renames.get(path) ?? path)
    const missingRequiredPaths = requiredPaths.filter((path) => !headTree.has(path))
    for (const path of missingRequiredPaths) omitted.add(path)
    const requiredSet = new Set(requiredPaths.filter((path) => headTree.has(path)))
    const supportingPaths = [...new Set([...baseTree.keys(), ...headTree.keys()])]
      .filter((path) => requiredSet.has(path) || !changedPaths.has(path))
      .sort((a, b) => Number(requiredSet.has(b)) - Number(requiredSet.has(a)) ||
        Number(directories.has(dirname(b))) - Number(directories.has(dirname(a))) || comparePath(a, b))
    for (const path of supportingPaths) {
      const sides = requiredSet.has(path) ? (["head"] as const) : (["merge-base", "head"] as const)
      const assessed = sides
        .filter((side) => fileEntries.has(`${side}\0${path}`))
        .map((side) => ({ side, path, ...assess(side, path) }))
      const reason = assessed.find((item) => item.reason)?.reason
      if (reason) {
        for (const item of assessed) fileEntries.get(`${item.side}\0${path}`)!.reason = reason
        if (reason === "snapshot-limit" || requiredSet.has(path)) omitted.add(path)
        continue
      }
      const additional = assessed.filter(({ side, path }) => !written.has(`${side}/${path}`))
        .reduce((total, item) => total + Buffer.byteLength(item.content!), 0)
      if (snapshotBytes + additional > limits.maxSnapshotBytes) {
        for (const item of assessed) fileEntries.get(`${item.side}\0${path}`)!.reason = "snapshot-limit"
        omitted.add(path)
        continue
      }
      for (const item of assessed) await addFile(item.side, path, item.content!)
    }

    let instructions: ContextManifest["instructions"]
    if (reviewFile) {
      if (baseRules !== undefined) instructions = { sourceSha: baseSha, path: "REVIEW.md", text: baseRules }
      if (!instructions) omitted.add("REVIEW.md")
    }
    const manifest: ContextManifest = {
      snapshot,
      scope,
      fingerprintInput,
      status: omitted.size ? "partial" : "complete",
      limits,
      files,
      changes: manifestChanges,
      coverage: { includedPaths: [...included].sort(comparePath), omittedPaths: [...omitted].sort(comparePath) },
      ...(instructions ? { instructions } : {}),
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
