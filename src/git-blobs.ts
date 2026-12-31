import { createHash } from "node:crypto"
import { z } from "zod"

const objectIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).brand<"GitObjectId">()
export type GitObject = { oid: string; bytes: number }
export type BlobReadOptions = {
  repo: string
  objects: readonly GitObject[]
  maxBytes: number
  deadline: number
  cleanupTimeoutMs?: number
  env?: Record<string, string>
  signal?: AbortSignal
  framing?: "nul" | "newline"
  executable?: string
}

export const hardenedGitEnvironment = (env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> => ({
  PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  ...(env !== process.env && env.GIT_ALTERNATE_OBJECT_DIRECTORIES ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: env.GIT_ALTERNATE_OBJECT_DIRECTORIES } : {}),
  GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "0", GIT_ATTR_NOSYSTEM: "1",
})
export const gitHardening = ["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null"]

export class GitBlobError extends Error {
  constructor(message: string, readonly cleanupFailed = false) { super(message) }
}

// The parser never allocates a provider-advertised size. Every size has already been
// admitted from ls-tree and must match batch-check and the content header exactly.
export async function readGitBlobs(options: BlobReadOptions): Promise<Map<string, Uint8Array>> {
  const unique = new Map<string, number>()
  let total = 0
  for (const object of options.objects) {
    const oid = objectIdSchema.parse(object.oid)
    if (!Number.isSafeInteger(object.bytes) || object.bytes < 0) throw new GitBlobError("invalid Git object size")
    if (unique.has(oid)) {
      if (unique.get(oid) !== object.bytes) throw new GitBlobError("conflicting Git object sizes")
      continue
    }
    total += object.bytes
    if (total > options.maxBytes) throw new GitBlobError("Git objects exceed the admitted byte limit")
    unique.set(oid, object.bytes)
  }
  if (!unique.size) return new Map()
  const framing = options.framing ?? await gitBatchFraming(options)
  const delimiter = framing === "nul" ? 0 : 10
  const oids = [...unique.keys()]
  const checked = await batch("--batch-check", false)
  if (checked.size) throw new GitBlobError("unexpected batch-check content")
  return batch("--batch", true)

  async function batch(mode: "--batch-check" | "--batch", content: boolean): Promise<Map<string, Uint8Array>> {
    options.signal?.throwIfAborted()
    if (Date.now() >= options.deadline) throw new GitBlobError("Git batch exceeded preparation deadline")
    const proc = Bun.spawn([options.executable ?? "git", ...gitHardening, "-C", options.repo, "cat-file", mode, ...(framing === "nul" ? ["-Z"] : [])], {
      env: hardenedGitEnvironment(options.env), stdin: "pipe", stdout: "pipe", stderr: "pipe",
    })
    const stdout = proc.stdout.getReader(), stderr = proc.stderr.getReader()
    let timedOut = false, aborted = false, diagnosticBytes = 0
    let timer: ReturnType<typeof setTimeout>
    const stop = () => { proc.kill("SIGKILL"); void stdout.cancel().catch(() => {}); void stderr.cancel().catch(() => {}) }
    const expire = () => { timedOut = true; stop() }
    timer = setTimeout(expire, Math.max(1, options.deadline - Date.now()))
    const abort = () => { aborted = true; stop() }
    options.signal?.addEventListener("abort", abort, { once: true })
    const drain = (async () => {
      while (true) {
        const next = await stderr.read()
        if (next.done) break
        diagnosticBytes = Math.min(8_192, diagnosticBytes + next.value.byteLength)
      }
    })()
    const write = (async () => {
      for (const oid of oids) {
        proc.stdin.write(`${oid}${String.fromCharCode(delimiter)}`)
        await proc.stdin.flush()
      }
      await proc.stdin.end()
    })()
    let chunk = new Uint8Array(0), offset = 0
    async function readExact(count: number): Promise<Uint8Array> {
      const result = new Uint8Array(count)
      let copied = 0
      while (copied < count) {
        if (offset === chunk.byteLength) {
          const next = await stdout.read()
          if (next.done) throw new GitBlobError("incomplete Git batch framing")
          chunk = next.value; offset = 0
        }
        const length = Math.min(count - copied, chunk.byteLength - offset)
        result.set(chunk.subarray(offset, offset + length), copied)
        copied += length; offset += length
      }
      return result
    }
    async function header(): Promise<string> {
      const bytes: number[] = []
      while (bytes.length <= 160) {
        const byte = (await readExact(1))[0]!
        if (byte === delimiter) return new TextDecoder("ascii", { fatal: true }).decode(new Uint8Array(bytes))
        bytes.push(byte)
      }
      throw new GitBlobError("oversized Git batch header")
    }
    try {
      const result = new Map<string, Uint8Array>()
      for (const oid of oids) {
        const expected = `${oid} blob ${unique.get(oid)}`
        if (await header() !== expected) throw new GitBlobError("Git batch object identity, type, or size mismatch")
        if (content) {
          const bytes = await readExact(unique.get(oid)!)
          if ((await readExact(1))[0] !== delimiter) throw new GitBlobError("invalid Git batch content terminator")
          const digest = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex")
          if (digest !== oid) throw new GitBlobError("Git blob content does not match its object identity")
          result.set(oid, bytes)
        }
      }
      if (offset !== chunk.byteLength || !(await stdout.read()).done) throw new GitBlobError("unexpected trailing Git batch output")
      clearTimeout(timer)
      timer = setTimeout(expire, Math.max(1, Math.min(options.cleanupTimeoutMs ?? 5_000, options.deadline - Date.now())))
      await Promise.all([write, drain])
      const exit = await proc.exited
      if (timedOut || aborted) throw new GitBlobError(timedOut ? "Git batch exceeded preparation deadline or pipe cleanup limit" : "Git batch cancelled")
      if (exit !== 0) throw new GitBlobError(`Git batch failed with exit ${exit}; diagnostic bytes ${diagnosticBytes}`)
      return result
    } catch (error) {
      stop()
      // Attach handlers even when framing fails before input or diagnostic draining settles.
      void Promise.allSettled([write, drain])
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined
      const closed = await Promise.race([
        proc.exited.then(() => true),
        new Promise<false>((done) => { cleanupTimer = setTimeout(() => done(false), Math.max(1, Math.min(options.cleanupTimeoutMs ?? 5_000, options.deadline - Date.now()))) }),
      ])
      clearTimeout(cleanupTimer)
      throw new GitBlobError(timedOut ? "Git batch exceeded preparation deadline or pipe cleanup limit" : aborted ? "Git batch cancelled" : error instanceof Error ? error.message : "Git batch failed", !closed)
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", abort)
    }
  }
}

export async function gitBatchFraming(options: Pick<BlobReadOptions, "repo" | "deadline" | "env" | "executable">): Promise<"nul" | "newline"> {
  const proc = Bun.spawn([options.executable ?? "git", "--version"], { env: hardenedGitEnvironment(options.env), stdout: "pipe", stderr: "ignore" })
  const timer = setTimeout(() => proc.kill("SIGKILL"), Math.max(1, options.deadline - Date.now()))
  try {
    const text = await new Response(proc.stdout).text()
    if (await proc.exited !== 0) throw new GitBlobError("cannot determine Git batch framing")
    const version = /^git version (\d+)\.(\d+)/u.exec(text)
    if (!version) throw new GitBlobError("invalid Git version")
    return Number(version[1]) > 2 || Number(version[1]) === 2 && Number(version[2]) >= 42 ? "nul" : "newline"
  } finally { clearTimeout(timer) }
}

export function decodeTextBlob(bytes: Uint8Array): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text) ? undefined : text
  } catch { return undefined }
}

export function gitTreeEntry(input: { repo: string; commitSha: string; path: string; deadline: number; env?: Record<string, string> }): (GitObject & { regular: boolean }) | null {
  const { repo, commitSha, path, deadline, env } = input
  objectIdSchema.parse(commitSha)
  const run = (args: string[]) => {
    const timeout = Math.floor(deadline - Date.now())
    if (timeout <= 0) throw new GitBlobError("Git tree lookup exceeded its deadline")
    const result = Bun.spawnSync(["git", "--no-replace-objects", ...gitHardening, "-C", repo, ...args], {
      env: hardenedGitEnvironment(env), stdout: "pipe", stderr: "ignore", timeout, killSignal: "SIGKILL",
    })
    if (result.exitCode !== 0 || result.exitedDueToTimeout) throw new GitBlobError("fixed Git tree lookup failed")
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout)
  }
  if (run(["rev-parse", "--verify", "--end-of-options", commitSha + "^{commit}"]).trim() !== commitSha) {
    throw new GitBlobError("the source revision must identify a fixed Git commit")
  }
  const output = run(["ls-tree", "-l", "-z", "--full-tree", commitSha, "--", ":(literal)" + path])
  if (output === "") return null
  const tab = output.indexOf("\t")
  const header = /^(\d{6}) +(blob|commit|tree) +([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)$/u.exec(output.slice(0, tab))
  if (!header || output.slice(tab + 1) !== path + "\0") throw new GitBlobError("invalid literal Git tree entry")
  const [, mode, kind, oid, size] = header
  const bytes = size === "-" ? 0 : Number(size)
  if (!Number.isSafeInteger(bytes) || (kind === "blob" && size === "-")) throw new GitBlobError("the Git object size is unavailable")
  return { oid: oid!, bytes, regular: kind === "blob" && (mode === "100644" || mode === "100755") }
}
