import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decodeTextBlob, readGitBlobs } from "./git-blobs"

const git = (repo: string, args: string[], input?: Uint8Array) => {
  const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdin: input, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr))
  return new TextDecoder().decode(result.stdout).trim()
}

test("batch reads unique fixed objects including embedded NUL and newlines, with size admission", async () => {
  const repo = await mkdtemp(join(tmpdir(), "git-batch-"))
  try {
    git(repo, ["init", "--bare", "--quiet"])
    const bytes = Buffer.from("first\nsecond\0last\n"), empty = Buffer.alloc(0)
    const oid = git(repo, ["hash-object", "-w", "--stdin"], bytes), emptyOid = git(repo, ["hash-object", "-w", "--stdin"], empty)
    const objects = [{ oid, bytes: bytes.length }, { oid, bytes: bytes.length }, { oid: emptyOid, bytes: 0 }]
    const result = await readGitBlobs({ repo, objects, maxBytes: bytes.length, deadline: Date.now() + 5_000, framing: "newline" })
    expect(result.size).toBe(2)
    expect(Buffer.from(result.get(oid)!)).toEqual(bytes)
    expect(result.get(emptyOid)?.length).toBe(0)
    expect(decodeTextBlob(result.get(oid)!)).toBeUndefined()
    await expect(readGitBlobs({ repo, objects, maxBytes: 1, deadline: Date.now() + 5_000 })).rejects.toThrow("byte limit")
    await expect(readGitBlobs({ repo, objects: [{ oid: "0".repeat(40), bytes: 0 }], maxBytes: 1, deadline: Date.now() + 5_000 })).rejects.toThrow("mismatch")
    await expect(readGitBlobs({ repo, objects: [{ oid, bytes: 1 }], maxBytes: 1, deadline: Date.now() + 5_000 })).rejects.toThrow("mismatch")
    await expect(readGitBlobs({ repo, objects: [{ oid: "HEAD:path\ninjected", bytes: 1 }], maxBytes: 1, deadline: Date.now() + 5_000 })).rejects.toThrow()
  } finally { await rm(repo, { recursive: true, force: true }) }
})

for (const framing of ["newline", "nul"] as const) {
  for (const fault of ["none", "length", "identity", "truncated", "trailing", "stderr", "blocked"] as const) {
    test(`batch ${framing} handles fragmented pipes and ${fault}`, async () => {
      const repo = await mkdtemp(join(tmpdir(), "git-batch-pipe-"))
      const content = "data\n\0end", oid = createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex")
      try {
        const executable = join(repo, "git-fixture")
        await writeFile(executable, `#!${process.execPath}\nconst args=process.argv.slice(2), d=${framing === "nul" ? 0 : 10};
if (${JSON.stringify(fault)} === 'blocked') { setInterval(()=>{},1000); } else {
const input=await Bun.stdin.bytes();
if (${JSON.stringify(fault)} === 'stderr') await Bun.write(Bun.stderr, 'x'.repeat(1024*1024));
const header=${JSON.stringify(fault === "identity" ? "f".repeat(40) : oid)}+' blob '+${fault === "length" ? 999999999 : Buffer.byteLength(content)}+String.fromCharCode(d);
const output=Buffer.concat([Buffer.from(header), ...(args.includes('--batch') ? [Buffer.from(${JSON.stringify(fault === "truncated" ? content.slice(0, 2) : content)}),Buffer.from([d])] : []), ...(${JSON.stringify(fault)} === 'trailing' ? [Buffer.from('bad')] : [])]);
for (const byte of output) { await Bun.write(Bun.stdout, new Uint8Array([byte])); }
}`)
        await chmod(executable, 0o700)
        const run = readGitBlobs({ repo, objects: [{ oid, bytes: Buffer.byteLength(content) }], maxBytes: 100, executable, framing, deadline: Date.now() + (fault === "blocked" ? 120 : 5_000) })
        if (fault === "none" || fault === "stderr") expect(new TextDecoder().decode((await run).get(oid))).toBe(content)
        else await expect(run).rejects.toThrow()
      } finally { await rm(repo, { recursive: true, force: true }) }
    }, 10_000)
  }
}

test("deadline cancellation interrupts backpressured stdin without a partial result", async () => {
  const repo = await mkdtemp(join(tmpdir(), "git-batch-backpressure-"))
  try {
    const executable = join(repo, "blocked-git")
    await writeFile(executable, `#!${process.execPath}\nsetInterval(()=>{},1000);\n`)
    await chmod(executable, 0o700)
    const objects = Array.from({ length: 8_000 }, (_, index) => ({ oid: createHash("sha1").update(String(index)).digest("hex"), bytes: 0 }))
    await expect(readGitBlobs({ repo, objects, maxBytes: 0, deadline: Date.now() + 150, executable, framing: "newline" })).rejects.toThrow("deadline")
    const controller = new AbortController()
    const abort = setTimeout(() => controller.abort(), 50)
    try { await expect(readGitBlobs({ repo, objects, maxBytes: 0, deadline: Date.now() + 5_000, executable, framing: "newline", signal: controller.signal })).rejects.toThrow("cancelled") }
    finally { clearTimeout(abort) }
  } finally { await rm(repo, { recursive: true, force: true }) }
})

for (const scenario of ["delayed-content", "hung-exit"] as const) {
  test(`cleanup timeout applies after stdout EOF: ${scenario}`, async () => {
    const repo = await mkdtemp(join(tmpdir(), "git-batch-cleanup-"))
    const content = "guard\n", oid = createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex")
    try {
      const executable = join(repo, "git-fixture")
      await writeFile(executable, `#!${process.execPath}
await Bun.stdin.bytes();
if (process.argv.includes('--batch') && ${JSON.stringify(scenario)} === 'delayed-content') await Bun.sleep(120);
await Bun.write(Bun.stdout, ${JSON.stringify(`${oid} blob ${Buffer.byteLength(content)}\n`)});
if (process.argv.includes('--batch')) await Bun.write(Bun.stdout, ${JSON.stringify(content + "\n")});
if (process.argv.includes('--batch') && ${JSON.stringify(scenario)} === 'hung-exit') {
  const { closeSync } = await import('node:fs'); closeSync(1); closeSync(2);
  setInterval(() => {}, 1000);
}
`)
      await chmod(executable, 0o700)
      const started = Date.now()
      const reading = readGitBlobs({ repo, executable, objects: [{ oid, bytes: Buffer.byteLength(content) }], maxBytes: 100, framing: "newline", cleanupTimeoutMs: 50, deadline: started + 2_000 })
      if (scenario === "delayed-content") expect(new TextDecoder().decode((await reading).get(oid))).toBe(content)
      else {
        await expect(reading).rejects.toThrow("cleanup limit")
        expect(Date.now() - started).toBeLessThan(1_800)
      }
    } finally { await rm(repo, { recursive: true, force: true }) }
  })
}
