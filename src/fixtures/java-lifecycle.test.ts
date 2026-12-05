import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createJavaLifecycleRepository, verifyJavaLifecycle } from "./java-lifecycle"

test("H1 through H5 compile and independently expose A, B, recurrence and the normal path", async () => {
  const root = await mkdtemp(join(tmpdir(), "java-lifecycle-"))
  try {
    const repo = join(root, "repo")
    const commits = await createJavaLifecycleRepository(repo)
    const results = await verifyJavaLifecycle(repo, commits, join(root, "oracle"))
    expect(results.map(({ passed }) => passed)).toEqual([true, true, true, true, true, true])
    const tree = new TextDecoder().decode(Bun.spawnSync(["git", "-C", repo, "ls-tree", "-r", "--name-only", commits.H5], { stdout: "pipe" }).stdout)
    expect(tree).not.toContain("Assertions")
    expect(tree).not.toContain("oracle")
    expect(tree).not.toContain("labels")
  } finally { await rm(root, { recursive: true, force: true }) }
})
