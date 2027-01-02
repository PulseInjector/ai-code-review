import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hashText } from "../src/canonical-json"
import { parseServiceContext } from "../src/service-context"

function git(repo: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

test("offline packing is reproducible and reads only regular blobs at exact commits", async () => {
  const root = await mkdtemp(join(tmpdir(), "service-pack-"))
  try {
    const source = async (id: string, text: string) => {
      const repo = join(root, id)
      await mkdir(repo)
      await writeFile(join(repo, "contract.yaml"), text)
      git(repo, "init", "-q")
      await writeFile(join(repo, "oversized.txt"), "x".repeat(32_769))
      await writeFile(join(repo, "invalid.txt"), Buffer.from([0xC3, 0x28]))
      await symlink("contract.yaml", join(repo, "symlink.txt"))
      git(repo, "add", ".")
      git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture")
      await writeFile(join(repo, "contract.yaml"), "working tree content")
      return { repo: id, service: id, sourceId: id, repository: "example/" + id, path: "contract.yaml", commitSha: git(repo, "rev-parse", "HEAD") }
    }
    const sourceText = "\uFEFFname: orders\r\n"
    const orders = await source("orders", sourceText)
    const inventory = await source("inventory", "available: true\n")
    const spec = { schemaVersion: 1, service: "billing", sources: [orders, inventory], contracts: [], edges: [] }
    const specPath = join(root, "spec.json"), bundle = join(root, "bundle.json"), second = join(root, "second.json")
    const run = (flag: string, path: string) => Bun.spawnSync(["bun", "run", "scripts/pack-service-context.ts", "--spec", specPath, flag, path], { stdout: "pipe", stderr: "pipe" })
    await writeFile(specPath, JSON.stringify(spec))
    const packed = run("--out", bundle)
    expect(packed.stderr.toString()).toBe("")
    expect(packed.exitCode).toBe(0)
    await writeFile(specPath, JSON.stringify({ ...spec, sources: [...spec.sources].reverse() }))
    expect(run("--out", second).exitCode).toBe(0)
    const bytes = await readFile(bundle)
    expect(await readFile(second)).toEqual(bytes)
    expect(parseServiceContext(bytes).sources[1]).toMatchObject({ text: sourceText, sha256: hashText(sourceText) })
    expect(run("--check", bundle).exitCode).toBe(0)
    await writeFile(bundle, Buffer.concat([bytes.subarray(0, -1), Buffer.from(" ")]))
    expect(run("--check", bundle).exitCode).toBe(1)
    for (const invalid of [{ path: "../orders/contract.yaml" }, { path: "symlink.txt" }, { path: "oversized.txt" }, { path: "invalid.txt" }, { commitSha: "HEAD" }]) {
      await writeFile(specPath, JSON.stringify({ ...spec, sources: [{ ...orders, ...invalid }] }))
      expect(run("--out", bundle).exitCode).toBe(1)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
