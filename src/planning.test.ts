import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planLocal } from "./planning"

test("offline planning is deterministic and omits model credentials", async () => {
  const repo = await mkdtemp(join(tmpdir(), "review-planning-"))
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repo, ...args])
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  try {
    git("init", "--quiet")
    git("config", "user.name", "Planning Test")
    git("config", "user.email", "planning@example.invalid")
    git("config", "commit.gpgsign", "false")
    await writeFile(join(repo, "sample.ts"), "const sample = 1;\n")
    git("add", ".")
    git("commit", "--quiet", "-m", "base")
    const base = git("rev-parse", "HEAD")
    await writeFile(join(repo, "sample.ts"), "const sample = 2;\n")
    git("commit", "--quiet", "-am", "change")
    const input = { repo, base, head: git("rev-parse", "HEAD") }
    const env = { REVIEW_MODEL_BASE_URL: "https://example.invalid/v1", REVIEW_MODEL_ID: "example", REVIEW_MODEL_API_KEY: "private-test-token" }
    const first = await planLocal(input, env)
    expect(JSON.stringify(first)).toBe(JSON.stringify(await planLocal(input, { ...env, REVIEW_MODEL_API_KEY: "" })))
    expect(JSON.stringify(first)).not.toContain(env.REVIEW_MODEL_API_KEY)
    expect(first.contextBudget.limitBytes).toBe(33_554_432)
  } finally { await rm(repo, { recursive: true, force: true }) }
})
