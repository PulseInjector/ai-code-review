import { buildDiscoveryPrompts } from "./discovery"
import { validateChangeAnchor } from "./phase-validation"
import { gitShaSchema } from "./identity"
import { completeCheckpointSchema } from "./state"
import { fingerprintFixture } from "./fixtures/review-scope"
import { serviceContextFixture } from "./fixtures/service-context"
import { serviceContextPath } from "./coverage"
import { contextPlan } from "./planning"
import { expect, spyOn, test } from "bun:test"
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { parseReviewInput } from "./cli"
import { analyzeContext, prepareContext, type ReviewLimits } from "./context"
import * as gitBlobs from "./git-blobs"

function git(repo: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", repo, ...args], {
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  })
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr))
  return new TextDecoder().decode(result.stdout).trim()
}

async function repository(): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), "review-context-"))
  const repo = join(root, "repo")
  await mkdir(repo)
  git(repo, "init", "--quiet", "--initial-branch=main")
  git(repo, "config", "user.name", "Context Test")
  git(repo, "config", "user.email", "context@example.invalid")
  return { root, repo }
}

function commit(repo: string, message: string): string {
  git(repo, "add", "-A")
  git(repo, "commit", "--quiet", "-m", message)
  return git(repo, "rev-parse", "HEAD")
}

test("service material is pinned to base and a new base bundle resets the checkpoint", async () => {
  const { root, repo } = await repository()
  try {
    const bundlePath = join(repo, serviceContextPath)
    await mkdir(join(repo, ".review"))
    await writeFile(join(repo, "Code.java"), "class Code {}\n")
    const ancestor = commit(repo, "common ancestor")
    const pinned = serviceContextFixture()
    await writeFile(bundlePath, JSON.stringify(pinned))
    const base = commit(repo, "pin reviewed contract")

    git(repo, "switch", "--quiet", "-c", "topic", ancestor)
    await mkdir(join(repo, ".review"), { recursive: true })
    await writeFile(bundlePath, JSON.stringify(serviceContextFixture({ orders: "A competing head contract.\n" })))
    await writeFile(join(repo, "Code.java"), "class Code { int a; }\n")
    const firstHead = commit(repo, "change code and propose different contract")
    const options = { checkpoint: null, rebuildReceiptPresent: false, fingerprint: fingerprintFixture(), requiredPaths: [] }
    const out = join(root, "run")
    const first = await prepareContext({ repo, base, head: firstHead, out }, undefined, undefined, { scope: options })
    expect(first.snapshot.mergeBaseSha).toBe(ancestor)
    expect(first.serviceContextDigest).toBe(pinned.bundleDigest)
    expect(first.coverage.includedPaths).toEqual(["Code.java"])
    expect(first.changes.find(({ newPath }) => newPath === serviceContextPath)?.included).toBe(false)
    const material = join(out, "material/contracts/orders.txt")
    expect(await readFile(material, "utf8")).toBe(pinned.sources[0]!.text)
    expect((await stat(material)).mode & 0o777).toBe(0o444)
    const plan = contextPlan(first, { kind: "unconfigured", missing: [] })
    expect(plan).toMatchObject({ serviceContextDigest: pinned.bundleDigest, serviceContextSourceCount: 1 })
    expect(JSON.stringify(plan)).not.toContain(pinned.sources[0]!.text.trim())

    const checkpoint = contextCheckpoint(first)
    git(repo, "mv", serviceContextPath, "proposed-contract.txt")
    await writeFile(join(repo, "Code.java"), "class Code { int a, b; }\n")
    const head = commit(repo, "rename the untrusted bundle during incremental review")
    const scope = { ...options, checkpoint }
    const incremental = await analyzeContext({ repo, base, head }, undefined, undefined, { scope })
    expect(incremental.manifest.scope?.kind).toBe("incremental")
    expect(incremental.manifest.serviceContextDigest).toBe(pinned.bundleDigest)
    expect(incremental.manifest.coverage.includedPaths).toEqual(["Code.java"])
    expect(incremental.reservedServiceContextPaths.has("proposed-contract.txt")).toBe(true)

    git(repo, "switch", "--quiet", "main")
    const updated = serviceContextFixture({ orders: "Upstream rejects missing orders.\n" })
    await writeFile(bundlePath, JSON.stringify(updated))
    const updatedBase = commit(repo, "approve the new contract on base")
    const full = await analyzeContext({ repo, base: updatedBase, head }, undefined, undefined, { scope })
    expect(full.manifest.scope).toMatchObject({ kind: "full", fallbackReason: "config-changed" })
    expect(full.manifest.serviceContextDigest).toBe(updated.bundleDigest)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("a missing base bundle is optional and invalid base entries fail preparation", async () => {
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "Code.java"), "class Code {}\n")
    const absent = commit(repo, "no bundle")
    const bundlePath = join(repo, serviceContextPath)
    await mkdir(join(repo, ".review"))
    await symlink("../Code.java", bundlePath)
    const link = commit(repo, "non-regular bundle")
    await rm(bundlePath)
    await mkdir(bundlePath)
    await writeFile(join(bundlePath, "entry.txt"), "not a bundle")
    const directory = commit(repo, "bundle path is a directory")
    await rm(bundlePath, { recursive: true })
    git(repo, "rm", "-r", "--cached", serviceContextPath)
    git(repo, "update-index", "--add", "--cacheinfo", "160000," + absent + "," + serviceContextPath)
    git(repo, "commit", "--quiet", "-m", "bundle path is a gitlink")
    const gitlink = git(repo, "rev-parse", "HEAD")
    git(repo, "rm", "--cached", serviceContextPath)
    await writeFile(bundlePath, JSON.stringify({ ...serviceContextFixture(), bundleDigest: "f".repeat(64) }))
    const malformed = commit(repo, "incorrect bundle digest")
    expect((await analyzeContext({ repo, base: absent, head: malformed })).manifest.serviceContextDigest).toBeNull()
    for (const base of [link, directory, gitlink, malformed]) {
      await expect(analyzeContext({ repo, base, head: malformed })).rejects.toThrow("invalid .review/service-context.json at baseSha")
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("prepares fixed Git snapshots with rename, deletion, and excluded inputs", async () => {
  const { root, repo } = await repository()
  try {
    await mkdir(join(repo, "src"))
    await mkdir(join(repo, ".opencode"))
    await writeFile(join(repo, "src/old.txt"), "rename me\n")
    await writeFile(join(repo, "src/deleted.txt"), "removed\n")
    await writeFile(join(repo, "src/Service.java"), "class Service { int n = 0; }\n")
    await writeFile(join(repo, "AGENTS.md"), "untrusted instructions\n")
    await writeFile(join(repo, ".env"), "secret=value\n")
    await writeFile(join(repo, ".opencode/plugin.js"), "side effect\n")
    await writeFile(join(repo, "REVIEW.md"), "Review service behavior.\n")
    const base = commit(repo, "base")
    git(repo, "mv", "src/old.txt", "src/renamed.txt")
    git(repo, "rm", "src/deleted.txt")
    await writeFile(join(repo, "src/Service.java"), "class Service { int n = 1; }\n")
    await writeFile(join(repo, "src/image.bin"), Buffer.from([0, 1, 2, 3]))
    await writeFile(join(root, "outside.txt"), "outside\n")
    await symlink(join(root, "outside.txt"), join(repo, "src/linked.txt"))
    const head = commit(repo, "change")
    const out = join(root, "run")
    const manifest = await prepareContext({ repo, base, head, out })

    expect(manifest.snapshot).toEqual({ baseSha: base, headSha: head, mergeBaseSha: base })
    expect(manifest.status).toBe("partial")
    expect(manifest.changes.some((change) => change.status.startsWith("R") && change.oldPath === "src/old.txt" && change.newPath === "src/renamed.txt" && change.included)).toBe(true)
    expect(manifest.changes.some((change) => change.status === "D" && change.oldPath === "src/deleted.txt" && change.included)).toBe(true)
    expect(manifest.changes.find((change) => change.newPath === "src/image.bin")?.reason).toBe("non-text")
    expect(manifest.changes.find((change) => change.newPath === "src/linked.txt")?.reason).toBe("non-regular")
    expect(await readFile(join(out, "material/merge-base/src/Service.java"), "utf-8")).toContain("n = 0")
    expect(await readFile(join(out, "material/head/src/Service.java"), "utf-8")).toContain("n = 1")
    expect(await readFile(join(out, "material/merge-base/src/deleted.txt"), "utf-8")).toBe("removed\n")
    expect(await readFile(join(out, "material/head/src/renamed.txt"), "utf-8")).toBe("rename me\n")
    expect(manifest.instructions).toEqual({ sourceSha: base, path: "REVIEW.md", text: "Review service behavior.\n" })
    expect((await readdir(join(out, "material/head"))).sort()).toEqual(["src"])
    expect((await readdir(join(out, "material/patches"))).length).toBe(3)
    expect(manifest.files.find((file) => file.path === "AGENTS.md")?.reason).toBe("excluded-path")
    expect(manifest.files.find((file) => file.path === ".env")?.reason).toBe("excluded-path")
    expect(manifest.coverage.incompletePaths.map(({ path }) => path)).toEqual(["src/image.bin", "src/linked.txt"])

    await writeFile(join(repo, "src/Service.java"), "class Service { int n = 2; }\n")
    commit(repo, "later")
    const fixed = await prepareContext({ repo, base, head, out: join(root, "fixed") })
    expect(fixed.snapshot.headSha).toBe(head)
    expect(await readFile(join(root, "fixed/material/head/src/Service.java"), "utf-8")).toContain("n = 1")

    const command = Bun.spawnSync(["bun", "run", "review", "--", "--repo", repo, "--base", base, "--head", head, "--out", join(root, "cli")], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, REVIEW_MODEL_API_KEY: "", REVIEW_HISTORY_DIRECTORY: join(await realpath(root), "history") },
    })
    expect(command.exitCode).toBe(1)
    expect(JSON.parse(new TextDecoder().decode(command.stdout)).result.status).toBe("failed")
    expect(JSON.parse(await readFile(join(root, "cli/manifest.json"), "utf-8")).snapshot.headSha).toBe(head)
    expect(await readFile(join(root, "cli/report.md"), "utf-8")).toContain("failed")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("records changed-file, patch, and snapshot limits as partial coverage", async () => {
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "a.txt"), "old a\n")
    await writeFile(join(repo, "b.txt"), "old b\n")
    const base = commit(repo, "base")
    await writeFile(join(repo, "a.txt"), "new a\n")
    await writeFile(join(repo, "b.txt"), "new b\n")
    const head = commit(repo, "head")
    const input = { repo, base, head }
    const limits: ReviewLimits = { maxChangedFiles: 1, maxPatchBytes: 262144, maxSnapshotBytes: 8388608 }
    const count = await prepareContext({ ...input, out: join(root, "count") }, limits)
    expect(count.status).toBe("partial")
    expect(count.changes.filter((change) => change.included)).toHaveLength(1)
    expect(count.changes.find((change) => !change.included)?.reason).toBe("changed-file-limit")
    expect(count.coverage.incompletePaths.map(({ path }) => path)).toHaveLength(1)

    const patch = await prepareContext({ ...input, out: join(root, "patch") }, { ...limits, maxChangedFiles: 2, maxPatchBytes: 1 })
    expect(patch.status).toBe("partial")
    expect(patch.changes.every((change) => change.reason === "patch-limit")).toBe(true)
    expect(await readdir(join(root, "patch/material/patches"))).toEqual([])

    const snapshot = await prepareContext({ ...input, out: join(root, "snapshot") }, { ...limits, maxChangedFiles: 2, maxSnapshotBytes: 1 })
    expect(snapshot.status).toBe("partial")
    expect(snapshot.changes.every((change) => change.reason === "snapshot-limit")).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("oversized supporting files remain visible in partial coverage", async () => {
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "changed.txt"), "old\n")
    await writeFile(join(repo, "caller.txt"), "x".repeat(101))
    const base = commit(repo, "base")
    await writeFile(join(repo, "changed.txt"), "new\n")
    const head = commit(repo, "head")
    const manifest = await prepareContext({ repo, base, head, out: join(root, "run") }, {
      maxChangedFiles: 50, maxPatchBytes: 262144, maxSnapshotBytes: 100,
    })
    expect(manifest.changes[0]?.included).toBe(true)
    expect(manifest.status).toBe("partial")
    expect(manifest.coverage.incompletePaths.map(({ path }) => path)).toEqual(["caller.txt"])
    expect(manifest.files.filter(({ path }) => path === "caller.txt").every(({ reason }) => reason === "snapshot-limit")).toBe(true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("change-only analysis keeps incremental rename anchors and content-based admission", async () => {
  const { root, repo } = await repository()
  const blobReads = spyOn(gitBlobs, "readGitBlobs")
  try {
    await mkdir(join(repo, "vendor"))
    await writeFile(join(repo, "vendor/original.yaml"), "apiVersion: v1\nkind: Service\nspec: {}\n")
    await writeFile(join(repo, "vendor/changed.json"), '{"apiVersion":"v1","kind":"Service","spec":{}}\n')
    await writeFile(join(repo, "vendor/plain.json"), "{}\n")
    await writeFile(join(repo, "changed.ts"), "export const value = 1;\n")
    const supportingPaths = ["support.ts", "oversized.ts", "vendor/stable.yaml", "vendor/stable.json"]
    await writeFile(join(repo, "support.ts"), "console.log(value);\n" + " ".repeat(800))
    await writeFile(join(repo, "oversized.ts"), "x".repeat(1_025))
    await writeFile(join(repo, "vendor/stable.yaml"), "kind: Service\napiVersion: v1\n")
    await writeFile(join(repo, "vendor/stable.json"), '{"kind":"Service","apiVersion":"v1"}\n')
    const base = commit(repo, "base")
    git(repo, "mv", "vendor/original.yaml", "vendor/renamed.yaml")
    const discoveryFromSha = commit(repo, "checkpoint rename")
    git(repo, "rm", "vendor/renamed.yaml")
    await writeFile(join(repo, "vendor/changed.json"), '{"apiVersion":"v1","kind":"Service","spec":{"ports":[]}}\n')
    await writeFile(join(repo, "vendor/plain.json"), '{"x":1}\n')
    await writeFile(join(repo, "changed.ts"), "export const value = 2;\n")
    const head = commit(repo, "head")
    const limits = { maxChangedFiles: 50, maxPatchBytes: 262_144, maxSnapshotBytes: 1_024 }
    const full = await analyzeContext({ repo, base, head }, limits, undefined, { discoveryFromSha })
    const requestedOids = () => blobReads.mock.calls.flatMap(([{ objects }]) => objects.map(({ oid }) => oid))
    const supportingOids = supportingPaths.map((path) => git(repo, "rev-parse", base + ":" + path))
    expect(requestedOids()).toEqual(expect.arrayContaining([supportingOids[0], supportingOids[2], supportingOids[3]]))
    blobReads.mockClear()
    const changesOnly = await analyzeContext({ repo, base, head }, limits, undefined, { discoveryFromSha, includeSupportingFiles: false })

    expect(changesOnly.manifest.changes).toEqual(full.manifest.changes)
    expect(changesOnly.manifest.changes.find(({ newPath }) => newPath === "vendor/changed.json")).toMatchObject({
      included: true, admission: [{ kind: "admitted", forceRules: ["force.kubernetes"], noiseRules: ["noise.vendored"] }],
    })
    expect(changesOnly.manifest.changes.find(({ oldPath }) => oldPath === "vendor/renamed.yaml")).toMatchObject({
      included: true, fullDeletedPath: "vendor/original.yaml", fullDeletedLines: [{ startLine: 1, endLine: 3 }],
    })
    expect(changesOnly.manifest.changes.find(({ newPath }) => newPath === "vendor/plain.json")?.reason).toBe("excluded-path")
    expect(full.manifest.coverage.incompletePaths).toContainEqual({ path: "support.ts", reason: "snapshot-limit" })
    expect(full.materialFiles.has("head/vendor/stable.yaml")).toBe(true)
    expect(changesOnly.manifest.status).toBe("complete")
    const changesOnlyOids = requestedOids()
    for (const [index, path] of supportingPaths.entries()) {
      expect(changesOnlyOids).not.toContain(supportingOids[index]!)
      expect(changesOnly.materialFiles.has("head/" + path)).toBe(false)
      expect(changesOnly.materialFiles.has("merge-base/" + path)).toBe(false)
    }
  } finally {
    blobReads.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test("preparation refuses Git work after the shared deadline", async () => {
  const { root, repo } = await repository()
  try {
    await expect(prepareContext({ repo, base: "HEAD", head: "HEAD", out: join(root, "late") }, undefined, Date.now() - 1))
      .rejects.toThrow("deadline")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("uses the merge base for changes and the selected base for review instructions", async () => {
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "REVIEW.md"), "Original guidance.\n")
    await writeFile(join(repo, "feature.txt"), "original\n")
    const ancestor = commit(repo, "ancestor")
    await writeFile(join(repo, "REVIEW.md"), "Base guidance.\n")
    const base = commit(repo, "base guidance")
    git(repo, "switch", "--quiet", "-c", "feature", ancestor)
    await writeFile(join(repo, "feature.txt"), "changed\n")
    const head = commit(repo, "feature")
    const out = join(root, "run")
    const manifest = await prepareContext({ repo, base, head, out })

    expect(manifest.snapshot.mergeBaseSha).toBe(ancestor)
    expect(manifest.snapshot.baseSha).toBe(base)
    expect(manifest.instructions?.text).toBe("Base guidance.\n")
    expect(manifest.changes.map((change) => change.newPath)).toEqual(["feature.txt"])
    expect(await readFile(join(out, "material/merge-base/feature.txt"), "utf-8")).toBe("original\n")
    expect(await readFile(join(out, "material/head/feature.txt"), "utf-8")).toBe("changed\n")
    expect(manifest.status).toBe("complete")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("rejects malformed CLI options and existing output directories", async () => {
  expect(parseReviewInput(["--", "--repo", "r", "--base", "b", "--head", "h", "--out", "o"])).toEqual({ repo: "r", base: "b", head: "h", out: "o" })
  expect(() => parseReviewInput(["--repo", "r", "--repo", "r", "--base", "b", "--head", "h", "--out", "o"])).toThrow()
  expect(() => parseReviewInput(["--repo", "r", "--head", "h", "--out", "o"])).toThrow()
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "file.txt"), "content\n")
    const sha = commit(repo, "base")
    await expect(prepareContext({ repo, base: sha, head: sha, out: root })).rejects.toThrow("new directory")
    await symlink(repo, join(root, "repo-link"))
    await expect(prepareContext({ repo, base: sha, head: sha, out: join(root, "repo-link", "run") })).rejects.toThrow("outside the repository")
    await expect(prepareContext({ repo, base: sha, head: sha, out: join(repo, "new-parent", "run") })).rejects.toThrow()
    await expect(access(join(repo, "new-parent"))).rejects.toThrow()
    await expect(prepareContext({ repo, base: "not-a-ref", head: sha, out: join(root, "bad") })).rejects.toThrow("git rev-parse failed")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function contextCheckpoint(manifest: Awaited<ReturnType<typeof prepareContext>>) {
  if (manifest.scope === null) throw new Error("fixture requires a scoped manifest")
  const instant = "2026-12-02T00:00:00Z"
  return completeCheckpointSchema.parse({ snapshot: manifest.snapshot, scope: manifest.scope, reviewFingerprint: manifest.scope.reviewFingerprint,
    execution: { kind: "actions", reviewRunId: "gh-100-1", workflowRunId: "100", attempt: 1, trigger: { kind: "manual" },
      triggeredAt: instant, startedAt: instant, runUrl: "https://github.com/owner/repo/actions/runs/100/attempts/1" },
    resultDigest: "a".repeat(64), reportBodyDigest: "b".repeat(64), commentId: "501",
    postcheck: { baseSha: manifest.snapshot.baseSha, headSha: manifest.snapshot.headSha, observedAt: instant } })
}

const scopeOptions = (checkpoint: ReturnType<typeof contextCheckpoint> | null = null, requiredPaths: string[] = []) => ({
  scope: { checkpoint, requiredPaths, fingerprint: fingerprintFixture(), rebuildReceiptPresent: false },
})

test("incremental patches cite the checkpoint while snapshot trees and old-finding material keep their own sources", async () => {
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "changed.txt"), "base value\n")
    await writeFile(join(repo, "Old.java"), "class Old {}\n")
    const base = commit(repo, "base")
    await writeFile(join(repo, "changed.txt"), "first value\n")
    await writeFile(join(repo, "temporary.txt"), "created at checkpoint\n")
    const firstHead = commit(repo, "first complete snapshot")
    const first = await prepareContext({ repo, base, head: firstHead, out: join(root, "first") }, undefined, undefined, scopeOptions())
    const checkpoint = contextCheckpoint(first)
    await writeFile(join(repo, "changed.txt"), "second value\n")
    git(repo, "mv", "Old.java", "Renamed.java")
    git(repo, "rm", "temporary.txt")
    const head = commit(repo, "later snapshot")
    const out = join(root, "incremental")
    const manifest = await prepareContext({ repo, base, head, out }, undefined, undefined, scopeOptions(checkpoint, ["Old.java"]))
    expect(manifest.scope).toMatchObject({ kind: "incremental", fromSha: firstHead, toSha: head })
    expect(manifest.snapshot).toEqual({ baseSha: base, headSha: head, mergeBaseSha: base })
    expect(manifest.changes.every(({ sourceSha }) => sourceSha === firstHead)).toBe(true)
    const changed = manifest.changes.find(({ newPath }) => newPath === "changed.txt")!
    const patch = await readFile(join(out, changed.patch!), "utf8")
    expect(patch).toContain("-first value")
    expect(patch).toContain("+second value")
    expect(patch).not.toContain("-base value")
    expect(await readFile(join(out, "material/merge-base/changed.txt"), "utf8")).toBe("base value\n")
    expect(await readFile(join(out, "material/head/Renamed.java"), "utf8")).toBe("class Old {}\n")
    expect(manifest.changes.find(({ oldPath }) => oldPath === "temporary.txt")?.included).toBe(true)
    expect(manifest.status).toBe("complete")
    const same = await prepareContext({ repo, base, head: firstHead, out: join(root, "same") }, undefined, undefined, scopeOptions(checkpoint, ["Old.java"]))
    expect(same.scope).toMatchObject({ kind: "incremental", fromSha: firstHead, toSha: firstHead })
    expect(same.changes).toEqual([])
    expect(same.files.some(({ side, path, included }) => side === "head" && path === "Old.java" && included)).toBe(true)
    const missing = await prepareContext({ repo, base, head, out: join(root, "missing") }, undefined, undefined, scopeOptions(checkpoint, ["Missing.java"]))
    expect(missing.status).toBe("partial")
    expect(missing.coverage.incompletePaths.map(({ path }) => path)).toContain("Missing.java")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("real Git scope fallback handles missing objects, force pushes, base changes, rules and fingerprint changes", async () => {
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "changed.txt"), "base\n")
    await writeFile(join(repo, "REVIEW.md"), "Base rules.\n")
    const base = commit(repo, "base")
    await writeFile(join(repo, "changed.txt"), "first\n")
    const firstHead = commit(repo, "first")
    const first = await prepareContext({ repo, base, head: firstHead, out: join(root, "first") }, undefined, undefined, scopeOptions())
    const checkpoint = contextCheckpoint(first)
    await writeFile(join(repo, "changed.txt"), "next\n")
    const head = commit(repo, "next")
    const run = async (label: string, options = scopeOptions(checkpoint), selectedBase = base, selectedHead = head) => {
      return await prepareContext({ repo, base: selectedBase, head: selectedHead, out: join(root, label) }, undefined, undefined, options)
    }
    expect((await run("missing", scopeOptions({ ...checkpoint, snapshot: { ...checkpoint.snapshot, headSha: "e".repeat(40) }, postcheck: { ...checkpoint.postcheck, headSha: gitShaSchema.parse("e".repeat(40)) } }))).scope)
      .toMatchObject({ kind: "full", fallbackReason: "history-missing", fromSha: base })
    expect((await run("new-base", scopeOptions(checkpoint), firstHead)).scope).toMatchObject({ fallbackReason: "base-changed" })
    expect((await run("merge-base", scopeOptions({ ...checkpoint, snapshot: { ...checkpoint.snapshot, mergeBaseSha: firstHead } }))).scope).toMatchObject({ fallbackReason: "merge-base-changed" })
    const changedConfig = scopeOptions(checkpoint)
    changedConfig.scope.fingerprint.routing.discovery.id = "different-model"
    expect((await run("fingerprint", changedConfig)).scope).toMatchObject({ fallbackReason: "config-changed" })
    expect((await run("absent", scopeOptions())).scope).toMatchObject({ fallbackReason: "no-checkpoint", fromSha: base })
    git(repo, "switch", "--quiet", "-c", "force-push", base)
    await writeFile(join(repo, "changed.txt"), "replacement\n")
    const forcedHead = commit(repo, "replacement history")
    expect((await run("force", scopeOptions(checkpoint), base, forcedHead)).scope).toMatchObject({ fallbackReason: "non-ancestor" })
    await writeFile(join(repo, "REVIEW.md"), "Updated base rules.\n")
    const rulesBase = commit(repo, "new rules")
    const rules = await run("rules", scopeOptions(checkpoint), rulesBase, rulesBase)
    expect(rules.scope).toMatchObject({ fallbackReason: "config-changed" })
    expect(rules.instructions?.sourceSha).toBe(rulesBase)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("base migration roots and force rules survive noise and head attribute attacks", async () => {
  const { root, repo } = await repository()
  try {
    for (const directory of ["vendor/schema", "vendor/db", "src", ".github/workflows"]) await mkdir(join(repo, directory), { recursive: true })
    await writeFile(join(repo, "review.config.json"), '{"migrationRoots":["vendor/schema"]}\n')
    await writeFile(join(repo, ".gitattributes"), "vendor/** linguist-generated\nsrc/generated.ts linguist-generated\n")
    await writeFile(join(repo, "src/generated.ts"), "old generated\n")
    await writeFile(join(repo, "src/service.ts"), "old\n")
    await writeFile(join(repo, "vendor/schema/change.ts"), "old\n")
    const base = commit(repo, "base policy")
    for (const path of ["src/service.ts", "vendor/schema/change.ts", "vendor/db/change.sql", ".github/workflows/test.yml", "vendor/package.json", "src/generated.ts"]) await writeFile(join(repo, path), "new\n")
    await writeFile(join(repo, ".gitattributes"), "* linguist-generated\n*.ts linguist-vendored=true\n")
    await writeFile(join(repo, "review.config.json"), '{"migrationRoots":[]}\n')
    const head = commit(repo, "head exclusion attack")
    await writeFile(join(repo, ".git/info/attributes"), "* linguist-generated\n")
    const manifest = await prepareContext({ repo, base, head, out: join(root, "run") })
    for (const path of ["src/service.ts", "vendor/schema/change.ts", "vendor/db/change.sql", ".github/workflows/test.yml", "vendor/package.json", ".gitattributes"]) expect(manifest.changes.find((change) => change.newPath === path)?.included).toBe(true)
    expect(manifest.policyDiagnostics).toContain("head-attribute-downgrade: .gitattributes")
    if (manifest.policyDiagnostics.some((diagnostic) => diagnostic.startsWith("base-attributes-unavailable:"))) {
      expect(manifest.changes.find(({ newPath }) => newPath === "src/generated.ts")?.included).toBe(true)
    } else expect(manifest.coverage.excludedPaths).toContainEqual({ path: "src/generated.ts", reason: "generated", ruleId: "attribute.linguist-generated", source: "base-attributes", sourceSha: base })
    expect(manifest.changes.find((change) => change.newPath === "vendor/schema/change.ts")?.admission[0]?.forceRules).toContain("force.migration-sql")
    const service = manifest.changes.find((change) => change.newPath === "src/service.ts")!
    expect(service).toMatchObject({ sourceSha: base, oldPath: "src/service.ts", newPath: "src/service.ts", deletedLines: [{ startLine: 1, endLine: 1 }], addedLines: [{ startLine: 1, endLine: 1 }] })
    expect(service.oldOid).toMatch(/^[0-9a-f]{40}$/u)
    expect(service.newOid).toMatch(/^[0-9a-f]{40}$/u)
    expect(service.patchDigest).toMatch(/^[0-9a-f]{64}$/u)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("bounded read-ahead windows do not charge rejected binary content to snapshot coverage", async () => {
  const { root, repo } = await repository()
  try {
    await writeFile(join(repo, "changed.txt"), "old\n")
    for (let index = 0; index < 6; index++) await writeFile(join(repo, `b${index}.bin`), Buffer.alloc(50, index))
    await writeFile(join(repo, "z.txt"), "support\n")
    const base = commit(repo, "binary supporting files")
    await writeFile(join(repo, "changed.txt"), "new\n")
    const head = commit(repo, "change")
    const manifest = await prepareContext({ repo, base, head, out: join(root, "run") }, { maxChangedFiles: 50, maxPatchBytes: 262144, maxSnapshotBytes: 100 })
    expect(manifest.status).toBe("complete")
    expect(manifest.coverage.incompletePaths).toEqual([])
    expect(await readFile(join(root, "run/material/head/z.txt"), "utf8")).toBe("support\n")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("renames cannot hide reviewed code under a noise directory", async () => {
  const { root, repo } = await repository()
  try {
    await mkdir(join(repo, "src")); await mkdir(join(repo, "vendor"))
    await writeFile(join(repo, "src/a.ts"), "const x = 1;\n")
    const base = commit(repo, "source")
    git(repo, "mv", "src/a.ts", "vendor/a.ts")
    const head = commit(repo, "move into vendor")
    const manifest = await prepareContext({ repo, base, head, out: join(root, "run") })
    expect(manifest.changes[0]?.included).toBe(true)
    expect(manifest.changes[0]?.admission.some(({ forceRules }) => forceRules.includes("force.rename-peer"))).toBe(true)
    expect(manifest.coverage.excludedPaths).toEqual([])
    expect(await readFile(join(root, "run/material/head/vendor/a.ts"), "utf8")).toBe("const x = 1;\n")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("fixed-tree bounded content admits Kubernetes noise while plain structured data stays excluded", async () => {
  const { root, repo } = await repository()
  try {
    await mkdir(join(repo, "vendor"))
    await writeFile(join(repo, "Chart.yaml"), "name: root\n")
    await writeFile(join(repo, "kustomization.yaml"), "resources: []\n")
    await writeFile(join(repo, "AGENTS.md"), "untrusted\n")
    await writeFile(join(repo, ".env"), "sensitive\n")
    await writeFile(join(repo, "vendor/a.ts"), "noise\n")
    await writeFile(join(repo, "vendor/service.yaml"), "apiVersion: v1\nkind: Service\nspec: {}\n")
    await writeFile(join(repo, "vendor/plain.json"), "{}\n")
    const base = commit(repo, "base")
    await writeFile(join(repo, "vendor/service.yaml"), "apiVersion: v1\nkind: Service\nspec: {ports: []}\n")
    await writeFile(join(repo, "vendor/plain.json"), "{\"x\":1}\n")
    const head = commit(repo, "head"), out = join(root, "run")
    const before = await readdir(root)
    const analysis = await analyzeContext({ repo, base, head })
    expect(await readdir(root)).toEqual(before)
    const manifest = await prepareContext({ repo, base, head, out })
    expect(manifest).toEqual(analysis.manifest)
    expect(manifest.changes.find(({ newPath }) => newPath === "vendor/service.yaml")).toMatchObject({ included: true, admission: [{ kind: "admitted", forceRules: ["force.kubernetes"] }] })
    expect(manifest.coverage.excludedPaths).toContainEqual({ path: "vendor/plain.json", reason: "vendored", ruleId: "noise.vendored", source: "registry", sourceSha: null })
    for (const path of ["AGENTS.md", ".env", "vendor/a.ts"]) expect(manifest.files.filter((file) => file.path === path).every(({ included }) => !included)).toBe(true)
    expect(await readFile(join(out, "material/head/vendor/service.yaml"), "utf8")).toContain("apiVersion")
    await expect(access(join(out, "material/head/vendor/plain.json"))).rejects.toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const action of ["delete", "modify", "rename-again"] as const) {
  test(`incremental ${action} anchors deletions to the original merge-base path`, async () => {
    const { root, repo } = await repository()
    try {
      const original = "class A {\n  void guard() {}\n  void stableOne() {}\n  void stableTwo() {}\n  void stableThree() {}\n}\n"
      await writeFile(join(repo, "A.java"), original)
      const base = commit(repo, "base")
      git(repo, "mv", "A.java", "B.java")
      const checkpoint = commit(repo, "checkpoint rename")
      if (action === "delete") git(repo, "rm", "B.java")
      else {
        await writeFile(join(repo, "B.java"), original.replace("  void guard() {}\n", ""))
        if (action === "rename-again") git(repo, "mv", "B.java", "C.java")
      }
      const head = commit(repo, "head"), out = join(root, "run")
      const manifest = await prepareContext({ repo, base, head, out }, undefined, Date.now() + 10_000, { discoveryFromSha: checkpoint })
      expect(manifest.changes[0]).toMatchObject({ included: true, fullDeletedPath: "A.java" })
      expect(manifest.changes[0]?.fullDeletedLines.length).toBeGreaterThan(0)
      expect(await readFile(join(out, "material/merge-base/A.java"), "utf8")).toBe(original)
      const prompts = await buildDiscoveryPrompts(manifest, join(out, "material"))
      const anchor = { side: "merge-base", path: "A.java", startLine: 2, endLine: 2, excerpt: "  void guard() {}" } as const
      expect(() => validateChangeAnchor(anchor, prompts.phaseValidation)).not.toThrow()
    } finally { await rm(root, { recursive: true, force: true }) }
  })
}

test("32 MiB admits the exact 2,000-file snapshot while 8 MiB reports omitted support", async () => {
  const { root, repo } = await repository()
  const limits = { maxChangedFiles: 50, maxPatchBytes: 262_144, maxSnapshotBytes: 8_388_608 }
  try {
    await mkdir(join(repo, "src"))
    for (let start = 0; start < 2_000; start += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, offset) => {
        const id = String(start + offset).padStart(4, "0")
        return writeFile(join(repo, "src", id + ".txt"), (id + "\n").padEnd(3_071, "a") + "\n")
      }))
    }
    const base = commit(repo, "base")
    await writeFile(join(repo, "src/1999.txt"), "changed\n".padEnd(3_071, "b") + "\n")
    const input = { repo, base, head: commit(repo, "same size change") }
    const full = (await analyzeContext(input)).manifest
    const partial = (await analyzeContext(input, limits)).manifest
    const snapshotBytes = (manifest: typeof full) => manifest.files.filter(({ included }) => included).reduce((sum, file) => sum + file.bytes, 0)
    expect(full.limits.maxSnapshotBytes).toBe(33_554_432)
    expect(full.status).toBe("complete")
    expect(full.coverage.incompletePaths).toEqual([])
    expect(snapshotBytes(full)).toBe(12_288_000)
    expect(partial.status).toBe("partial")
    expect(partial.coverage.incompletePaths).toHaveLength(635)
    expect(partial.coverage.incompletePaths.every(({ reason }) => reason === "snapshot-limit")).toBe(true)
    expect(snapshotBytes(partial)).toBe(8_386_560)
    for (const manifest of [full, partial]) expect(manifest.changes[0]).toMatchObject({ newPath: "src/1999.txt", included: true })
  } finally { await rm(root, { recursive: true, force: true }) }
}, 30_000)

test("tight snapshots favor supporting code that calls a changed symbol", async () => {
  const { root, repo } = await repository()
  try {
    await mkdir(join(repo, "src"))
    await mkdir(join(repo, "integration"))
    const changedPath = "src/core.ts", supportPath = "integration/entry.ts"
    const original = "export function computeInvoice() { return 1; }\n"
    const supporting = "export const total = computeInvoice();\n"
    await writeFile(join(repo, changedPath), original)
    await writeFile(join(repo, supportPath), supporting)
    await writeFile(join(repo, "src/aaa.ts"), "export const irrelevant = true;\n")
    const base = commit(repo, "base")
    await writeFile(join(repo, changedPath), original.replace("return 1", "return 2"))
    const head = commit(repo, "change")
    const { manifest } = await analyzeContext({ repo, base, head }, {
      maxChangedFiles: 50, maxPatchBytes: 262_144, maxSnapshotBytes: 2 * (original.length + supporting.length),
    })
    expect(manifest.coverage.includedPaths).toEqual([supportPath, changedPath])
    expect(manifest.coverage.incompletePaths).toContainEqual({ path: "src/aaa.ts", reason: "snapshot-limit" })
  } finally { await rm(root, { recursive: true, force: true }) }
})
