import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { z } from "zod"
import { canonicalJson, hashJson } from "./canonical-json"
import { validHistorySalvage, historySessionsSchema, historyRuntimeEvidenceSchema, historyCandidateOccurrenceSchema, historyCandidateSchema, historyReviewResultSchema, historyVerificationSchema } from "./history-wire"
import { digestSchema, instantSchema } from "./identity"
import { redactFloor } from "./redact"
import { emptyUsage, tokenCategories, type Usage } from "./usage"

const uuid = z.uuidv4()
const repositorySchema = z.strictObject({ path: z.string().min(1) })
const runEvidenceSchema = z.strictObject({
  runId: uuid, at: instantSchema, repository: repositorySchema,
  result: historyReviewResultSchema, resultDigest: digestSchema, candidates: z.array(historyCandidateSchema), verifications: z.array(historyVerificationSchema),
  configuration: z.json(), timing: z.json(), sessions: historySessionsSchema,
  candidateOccurrences: z.array(historyCandidateOccurrenceSchema).default([]), runtimeEvidence: historyRuntimeEvidenceSchema.nullable().default(null),
  terminalFailure: z.enum(["none", "budget-truncated", "run-failed"]),
}).refine((value) => value.runId === value.result.runId, "run identity mismatch")
  .refine((value) => validHistorySalvage(value, false), "invalid salvage evidence bindings")
const earlyFailureSchema = z.strictObject({ runId: uuid, at: instantSchema, repository: repositorySchema, code: z.string(), message: z.string() })
const eventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run-started"), runId: uuid, at: instantSchema, repository: repositorySchema, versions: z.json() }),
  z.strictObject({ kind: z.literal("run-finished"), evidence: runEvidenceSchema }),
  z.strictObject({ kind: z.literal("run-failed-before-snapshot"), evidence: earlyFailureSchema }),
  z.strictObject({ kind: z.literal("observation-run-finished"), evidence: z.json() }),
  z.strictObject({ kind: z.literal("batch-started"), batch: z.json() }),
  z.strictObject({ kind: z.literal("observation-intent"), batchId: uuid, observationId: digestSchema, at: instantSchema }),
  z.strictObject({ kind: z.literal("observation-finished"), observation: z.json() }),
  z.strictObject({ kind: z.literal("judgement"), judgement: z.json() }),
  z.strictObject({ kind: z.literal("batch-finished"), batchId: uuid, at: instantSchema, status: z.enum(["complete", "partial", "failed", "interrupted"]) }),
  z.strictObject({ kind: z.literal("acceptance-observed"), batchId: uuid, truthDigest: digestSchema, at: instantSchema }),
  z.strictObject({ kind: z.literal("shard-sealed"), writerId: uuid, sequence: z.int().nonnegative(), frames: z.int().nonnegative(), bytes: z.int().nonnegative(), firstAt: instantSchema.nullable(), lastAt: instantSchema.nullable() }),
])
export type StoreEvent = z.infer<typeof eventSchema>
export type JournalScope = { kind: "review" } | { kind: "eval"; batchId: string }
export type StoreLocation = { readonly root: string; readonly forbiddenCheckouts: readonly string[] }
export type Journal = { append(event: StoreEvent): Promise<{ digest: string; durability: "confirmed" }>; close(): Promise<void> }
export type HistoryQuery = { kind: "telemetry" } | { kind: "runs"; limit?: number; runId?: string } | { kind: "batch"; batchId: string } | { kind: "batches"; suite?: "dev" | "acceptance"; limit?: number } | { kind: "acceptance" }
export type HistoryIssue = { path: string; code: "incomplete-tail" | "damaged-frame" | "unsupported-version" | "conflict"; line: number }
export type HistorySnapshot = { records: StoreEvent[]; issues: HistoryIssue[]; redactions: { eventDigest: string; originalDigest: string }[]; digest: string; scannedShards: number }
export type PruneOptions = { olderThanDays?: number; maxSizeBytes?: number; keepMin?: number; apply?: boolean }
export type PruneCandidate = { path: string; bytes: number; modifiedAt: string; reason: "age" | "size" | "orphan-unsealed"; sealed: boolean }
export type PrunePlan = { applied: boolean; summary: { review: { shards: number; sealedShards: number; unsealedShards: number; bytes: number; oldestAt: string | null; newestAt: string | null }; eval: { batches: number; shards: number; bytes: number } }; plan: PruneCandidate[]; deleted: string[]; errors: { path: string; code: string; message: string }[] }

const FRAME_CAP = 4 * 1024 * 1024
const shardName = /^\d{8}T\d{6}Z-\d+-[0-9a-f-]{36}\.jsonl$/u
const historyFrameVersion = 3
const evalJournalDirectory = "eval-v3"
const frameSchema = z.strictObject({ version: z.literal(historyFrameVersion), writerId: uuid, sequence: z.int().nonnegative(), operationId: uuid, event: eventSchema, redacted: z.boolean(), originalDigest: digestSchema, digest: digestSchema })
const missing = (error: unknown) => error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT"
const inside = (parent: string, child: string) => { const path = relative(parent, child); return path === "" || path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path) }
async function statIfPresent(path: string) { try { return await lstat(path) } catch (error) { if (missing(error)) return undefined; throw error } }

function permissionError(message: string, path: string, mode: number): Error {
  return new Error(`${message}: ${path} has mode 0${(mode & 0o7777).toString(8).padStart(3, "0")}; set REVIEW_HISTORY_DIRECTORY=<private-0700-path> to use a private directory`)
}

async function admit(root: string, forbidden: readonly string[]): Promise<void> {
  if (!isAbsolute(root)) throw new Error("history root must be absolute")
  if (forbidden.some((path) => inside(resolve(path), root))) throw new Error("history root is inside a forbidden checkout")
  let current = root
  while (true) {
    const stat = await statIfPresent(current)
    if (stat?.isSymbolicLink()) throw new Error("history path must not contain symlinks")
    if (stat && !stat.isDirectory()) throw new Error("history path must contain directories only")
    if (await statIfPresent(join(current, ".git"))) throw new Error("history root must be outside Git checkouts")
    if (current === root && stat && (stat.mode & 0o077) !== 0) throw permissionError("history root must have private 0700 permissions", root, stat.mode)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { await directory.sync() } finally { await directory.close() }
}

async function privateDirectory(path: string): Promise<void> {
  const stat = await statIfPresent(path)
  if (!stat) {
    const parent = dirname(path)
    if (parent !== path && !await statIfPresent(parent)) await privateDirectory(parent)
    try { await mkdir(path, { mode: 0o700 }) } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) throw error
    }
    await syncDirectory(parent)
  }
  const actual = await lstat(path)
  if (!actual.isDirectory() || actual.isSymbolicLink() || (actual.mode & 0o077) !== 0) throw permissionError("managed history directories must have private 0700 permissions", path, actual.mode)
}

export async function resolveStoreLocation(input: { env: Readonly<Record<string, string | undefined>>; forbiddenCheckouts: readonly string[] }): Promise<StoreLocation> {
  const requested = input.env.REVIEW_HISTORY_DIRECTORY ?? join(input.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "ai-code-review")
  if (!isAbsolute(requested)) throw new Error("history directory must be absolute")
  const root = resolve(requested)
  await admit(root, input.forbiddenCheckouts)
  return { root, forbiddenCheckouts: input.forbiddenCheckouts.map((path) => resolve(path)) }
}

export async function createAutoRunPath(input: { location: StoreLocation; runId: string; at?: Date }): Promise<string> {
  const runId = uuid.parse(input.runId)
  const { location } = input
  await admit(location.root, location.forbiddenCheckouts)
  await privateDirectory(location.root)
  const runsDirectory = join(location.root, "runs")
  await privateDirectory(runsDirectory)
  await admit(runsDirectory, location.forbiddenCheckouts)
  const timestamp = (input.at ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/gu, "")
  const shortRunId = runId.replaceAll("-", "").slice(0, 12)
  const output = join(runsDirectory, `${timestamp}-${shortRunId}`)
  if (await statIfPresent(output)) throw new Error("auto-generated review output already exists")
  await admit(output, location.forbiddenCheckouts)
  return output
}

type Json = z.infer<ReturnType<typeof z.json>>
function scrub(value: Json, secrets: readonly string[]): Json {
  if (typeof value === "string") return redactFloor(value, secrets)
  if (Array.isArray(value)) return value.map((child) => scrub(child, secrets))
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      if (key !== redactFloor(key, secrets)) throw new Error("secret-rejected")
      return [key, scrub(child, secrets)]
    }))
  }
  return value
}

export async function openJournal(input: { location: StoreLocation; scope: JournalScope; deadlineEpochMs: number; secrets: readonly string[] }): Promise<Journal> {
  const { location, scope } = input
  await admit(location.root, location.forbiddenCheckouts)
  const parts = [location.root, join(location.root, "journals")]
  const directory = scope.kind === "review" ? join(location.root, "journals", "review") : join(location.root, "journals", evalJournalDirectory, uuid.parse(scope.batchId))
  if (scope.kind === "eval") parts.push(join(location.root, "journals", evalJournalDirectory))
  parts.push(directory)
  for (const path of parts) await privateDirectory(path)
  const writerId = randomUUID()
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/gu, "")
  const file = await open(join(directory, `${stamp}-${process.pid}-${writerId}.jsonl`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { await syncDirectory(directory) } catch (error) { await file.close(); throw error }
  let sequence = 0, bytes = 0
  let firstAt: string | null = null, lastAt: string | null = null
  let state: "open" | "closing" | "closed" | "failed" = "open"
  const failed = () => state === "failed"
  let tail = Promise.resolve()
  async function append(event: StoreEvent): Promise<{ digest: string; durability: "confirmed" }> {
    if (Date.now() >= input.deadlineEpochMs) throw new Error("history deadline exceeded")
    const original = eventSchema.parse(event)
    if (original.kind === "run-finished" && !validHistorySalvage(original.evidence, true)) throw new Error("invalid salvage text digest")
    if (Buffer.byteLength(canonicalJson(original)) > FRAME_CAP) throw new Error("history frame exceeds 4 MiB")
    const cleaned = scrub(z.json().parse(original), input.secrets)
    const parsed = eventSchema.safeParse(cleaned)
    if (!parsed.success) throw new Error("secret-rejected")
    const base = { version: historyFrameVersion, writerId, sequence, operationId: randomUUID(), event: parsed.data, redacted: canonicalJson(original) !== canonicalJson(parsed.data), originalDigest: hashJson(original) }
    const digest = hashJson(base)
    const buffer = Buffer.from(`${canonicalJson({ ...base, digest })}\n`)
    if (buffer.byteLength > FRAME_CAP) throw new Error("history frame exceeds 4 MiB")
    try {
      let offset = 0
      while (offset < buffer.byteLength) {
        const { bytesWritten } = await file.write(buffer, offset, buffer.byteLength - offset, null)
        if (bytesWritten === 0) throw new Error("history short write")
        offset += bytesWritten
      }
      await file.sync()
      sequence += 1
      bytes += buffer.byteLength
      const at = "at" in parsed.data ? parsed.data.at : "evidence" in parsed.data && parsed.data.evidence !== null && typeof parsed.data.evidence === "object" && "at" in parsed.data.evidence && typeof parsed.data.evidence.at === "string" ? parsed.data.evidence.at : new Date().toISOString()
      firstAt ??= at
      lastAt = at
      return { digest, durability: "confirmed" }
    } catch (error) {
      state = "failed"
      await file.close().catch(() => {})
      throw error
    }
  }
  return {
    append(event) {
      if (state !== "open") return Promise.reject(new Error("history writer is closed"))
      const result = tail.then(() => { if (state === "failed") throw new Error("history writer failed"); return append(event) })
      tail = result.then(() => {}, () => {})
      return result
    },
    async close() {
      if (state === "closed") return
      if (state !== "open") throw new Error("history writer is unavailable")
      state = "closing"
      await tail
      if (failed()) throw new Error("history writer failed")
      try {
        await append({ kind: "shard-sealed", writerId, sequence, frames: sequence, bytes, firstAt, lastAt })
      } finally { await file.close().catch(() => {}); if (!failed()) state = "closed" }
    },
  }
}

async function names(directory: string): Promise<string[]> {
  const stat = await statIfPresent(directory)
  if (!stat) return []
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error("unsafe managed history directory")
  return (await readdir(directory)).sort().reverse()
}

type FrameIntegrity = { originalDigest: string; redacted: boolean }
async function scanShard(path: string, accept: (event: StoreEvent, integrity: FrameIntegrity) => void) {
  const before = await lstat(path)
  const safe = (stat: typeof before) => !stat.isSymbolicLink() && stat.isFile() && (stat.mode & 0o077) === 0 && stat.nlink === 1
  if (!safe(before)) throw new Error("history shards must be private regular files")
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!safe(stat) || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error("history shard changed during admission")
    const issues: HistoryIssue[] = []
    let writer: string | undefined, sequence = 0, consumed = 0, sealed = false
    const chunk = Buffer.alloc(64 * 1024)
    let pending: Buffer[] = [], length = 0
    const line = () => {
      try {
        const json: unknown = JSON.parse(Buffer.concat(pending, length).toString("utf8"))
        if (json && typeof json === "object" && "version" in json && json.version !== historyFrameVersion) { issues.push({ path, code: "unsupported-version", line: sequence + 1 }); return false }
        const frame = frameSchema.parse(json)
        const { digest, ...base } = frame
        writer ??= frame.writerId
        if (hashJson(base) !== digest || frame.sequence !== sequence || frame.writerId !== writer || sealed ||
          !frame.redacted && frame.originalDigest !== hashJson(frame.event) ||
          frame.event.kind === "run-finished" && !frame.redacted && !validHistorySalvage(frame.event.evidence, true)) throw new Error("invalid frame")
        if (frame.event.kind === "shard-sealed" && (frame.event.writerId !== writer || frame.event.sequence !== sequence || frame.event.frames !== sequence || frame.event.bytes !== consumed)) throw new Error("invalid seal")
        sealed = frame.event.kind === "shard-sealed"
        accept(frame.event, { originalDigest: frame.originalDigest, redacted: frame.redacted })
        consumed += length + 1
        sequence++
        return true
      } catch { issues.push({ path, code: "damaged-frame", line: sequence + 1 }); return false }
    }
    scan: while (true) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null)
      if (!bytesRead) {
        if (length) issues.push({ path, code: "incomplete-tail", line: sequence + 1 })
        break
      }
      let offset = 0
      while (offset < bytesRead) {
        const next = chunk.indexOf(10, offset)
        const newline = next >= 0 && next < bytesRead ? next : bytesRead
        const size = newline - offset
        if (length + size + 1 > FRAME_CAP) { issues.push({ path, code: "damaged-frame", line: sequence + 1 }); break scan }
        if (size) pending.push(Buffer.from(chunk.subarray(offset, newline)))
        length += size
        if (newline < bytesRead) {
          if (!line()) break scan
          pending = []; length = 0
        }
        offset = newline + 1
      }
    }
    return { issues, bytes: stat.size, mtime: stat.mtimeMs, created: stat.birthtimeMs }
  } finally { await file.close() }
}

async function readShard(path: string) {
  const records: StoreEvent[] = [], integrity: FrameIntegrity[] = []
  const metadata = await scanShard(path, (event, receipt) => { records.push(event); integrity.push(receipt) })
  return { ...metadata, records, integrity }
}

function semanticKey(event: StoreEvent): string {
  if ("runId" in event) return `${event.kind}:${event.runId}`
  if (event.kind === "run-finished" || event.kind === "run-failed-before-snapshot") return `${event.kind}:${event.evidence.runId}`
  return hashJson(event)
}

export async function readHistory(input: { location: StoreLocation; query: HistoryQuery }): Promise<HistorySnapshot> {
  const { location, query } = input
  await admit(location.root, location.forbiddenCheckouts)
  const journalRoot = join(location.root, "journals")
  await names(journalRoot)
  const paths: string[] = []
  if (query.kind === "runs" || query.kind === "telemetry") {
    if (query.kind === "runs" && query.runId !== undefined) uuid.parse(query.runId)
    if (query.kind === "runs" && query.limit !== undefined) z.int().positive().parse(query.limit)
    const directory = join(journalRoot, "review")
    const inventory = await Promise.all((await names(directory)).filter((name) => shardName.test(name)).map(async (name) => ({ name, created: (await lstat(join(directory, name))).birthtimeMs })))
    inventory.sort((a, b) => b.name.slice(0, 16).localeCompare(a.name.slice(0, 16)) || b.created - a.created || b.name.localeCompare(a.name))
    paths.push(...inventory.map(({ name }) => join(directory, name)))
  } else {
    const directory = join(journalRoot, evalJournalDirectory)
    const batches = query.kind === "batch" ? [uuid.parse(query.batchId)] : (await names(directory)).filter((name) => uuid.safeParse(name).success)
    await names(directory)
    for (const batch of batches) paths.push(...(await names(join(directory, batch))).filter((name) => shardName.test(name)).map((name) => join(directory, batch, name)))
  }
  const records = new Map<string, StoreEvent>(), issues: HistoryIssue[] = []
  const originals = new Map<string, { originalDigest: string; redacted: boolean }>()
  const runs = new Set<string>()
  let scannedShards = 0
  for (const path of paths) {
    const shard = await readShard(path)
    scannedShards += 1
    const selected = query.kind !== "runs" || query.runId === undefined || shard.records.some((event) => "runId" in event ? event.runId === query.runId : (event.kind === "run-finished" || event.kind === "run-failed-before-snapshot") && event.evidence.runId === query.runId)
    if (!selected) continue
    issues.push(...shard.issues)
    for (const [index, event] of shard.records.entries()) {
      if (event.kind === "shard-sealed") continue
      const key = semanticKey(event)
      const previous = records.get(key)
      const integrity = shard.integrity[index]!
      if (previous && (canonicalJson(previous) !== canonicalJson(event) || originals.get(key)?.originalDigest !== integrity.originalDigest)) issues.push({ path, code: "conflict", line: 0 })
      else { records.set(key, event); originals.set(key, integrity) }
      if (event.kind === "run-started") runs.add(event.runId)
      if (event.kind === "run-finished" || event.kind === "run-failed-before-snapshot") runs.add(event.evidence.runId)
    }
    if (query.kind === "runs" && (query.runId !== undefined || runs.size >= (query.limit ?? 20))) break
  }
  let selected = [...records.values()]
  if (query.kind === "batches") selected = selected.filter((event) => event.kind === "batch-started" && (query.suite === undefined || event.batch !== null && typeof event.batch === "object" && "suite" in event.batch && event.batch.suite === query.suite)).slice(0, query.limit ?? 10)
  if (query.kind === "acceptance") selected = selected.filter((event) => event.kind === "acceptance-observed")
  const stable = [...selected].sort((a, b) => semanticKey(a).localeCompare(semanticKey(b)))
  const redactions = stable.flatMap((event) => { const original = originals.get(semanticKey(event))!; return original.redacted ? [{ eventDigest: hashJson(event), originalDigest: original.originalDigest }] : [] })
  return { records: selected, issues, redactions, digest: hashJson({ records: stable, redactions }), scannedShards }
}

export async function pruneReviewHistory(input: { location: StoreLocation; options?: PruneOptions }): Promise<PrunePlan> {
  const { location } = input
  await admit(location.root, location.forbiddenCheckouts)
  const options = z.strictObject({ olderThanDays: z.number().nonnegative().default(90), maxSizeBytes: z.int().nonnegative().default(200 * 1024 * 1024), keepMin: z.int().nonnegative().default(20), apply: z.boolean().default(false) }).parse(input.options ?? {})
  await names(join(location.root, "journals"))
  const directory = join(location.root, "journals", "review")
  const shards = await Promise.all((await names(directory)).filter((name) => shardName.test(name)).map(async (name) => ({ path: join(directory, name), ...await readShard(join(directory, name)) })))
  shards.sort((a, b) => b.path.slice(directory.length + 1, directory.length + 17).localeCompare(a.path.slice(directory.length + 1, directory.length + 17)) || b.created - a.created || b.path.localeCompare(a.path))
  const sealed = (shard: typeof shards[number]) => shard.issues.length === 0 && shard.records.at(-1)?.kind === "shard-sealed"
  const protectedPaths = new Set(shards.filter(sealed).slice(0, options.keepMin).map(({ path }) => path))
  let bytes = shards.reduce((sum, shard) => sum + shard.bytes, 0)
  const plan: PruneCandidate[] = []
  const now = Date.now()
  for (const shard of [...shards].reverse()) {
    const isSealed = sealed(shard)
    if (protectedPaths.has(shard.path) || !isSealed && now - shard.mtime <= 86_400_000) continue
    const expired = now - shard.mtime > options.olderThanDays * 86_400_000
    if (!expired && bytes <= options.maxSizeBytes) continue
    plan.push({ path: shard.path, bytes: shard.bytes, modifiedAt: new Date(shard.mtime).toISOString(), reason: !isSealed ? "orphan-unsealed" : expired ? "age" : "size", sealed: isSealed })
    bytes -= shard.bytes
  }
  const evalDirectory = join(location.root, "journals", evalJournalDirectory)
  const batches = (await names(evalDirectory)).filter((name) => uuid.safeParse(name).success)
  let evalBytes = 0, evalShards = 0
  for (const batch of batches) for (const name of await names(join(evalDirectory, batch))) {
    if (!shardName.test(name)) continue
    const shard = await readShard(join(evalDirectory, batch, name))
    evalBytes += shard.bytes; evalShards += 1
  }
  const result: PrunePlan = { applied: options.apply, summary: { review: { shards: shards.length, sealedShards: shards.filter(sealed).length, unsealedShards: shards.filter((shard) => !sealed(shard)).length, bytes: shards.reduce((sum, shard) => sum + shard.bytes, 0), oldestAt: shards.length ? new Date(Math.min(...shards.map(({ mtime }) => mtime))).toISOString() : null, newestAt: shards.length ? new Date(Math.max(...shards.map(({ mtime }) => mtime))).toISOString() : null }, eval: { batches: batches.length, shards: evalShards, bytes: evalBytes } }, plan, deleted: [], errors: [] }
  if (options.apply) {
    for (const candidate of plan) {
      try {
        await admit(location.root, location.forbiddenCheckouts)
        await names(directory)
        if (dirname(candidate.path) !== directory || !shardName.test(relative(directory, candidate.path))) throw new Error("prune path escaped review history")
        const stat = await statIfPresent(candidate.path)
        if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new Error("unsafe prune shard")
        if (stat) { await unlink(candidate.path); result.deleted.push(candidate.path) }
      } catch (error) { if (!missing(error)) result.errors.push({ path: candidate.path, code: "prune-failed", message: "could not safely unlink review shard" }) }
    }
    if (result.deleted.length) await syncDirectory(directory)
  }
  return result
}

export function parseTelemetrySince(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const date = /^\d{4}-\d{2}-\d{2}$/u.test(value)
  const parsed = (date ? z.iso.date() : z.iso.datetime({ offset: true })).safeParse(value)
  if (!parsed.success) throw new Error("--since must be a valid ISO calendar date or timestamp with an explicit offset")
  return Date.parse(date ? `${parsed.data}T00:00:00Z` : parsed.data)
}

export async function historyTelemetry(input: { location: StoreLocation; since?: string }) {
  const since = parseTelemetrySince(input.since), { location } = input
  await admit(location.root, location.forbiddenCheckouts)
  await names(join(location.root, "journals"))
  const directory = join(location.root, "journals", "review")
  const seen = new Map<string, { eventDigest: string; originalDigest: string }>()
  const started = new Set<string>(), completed = new Set<string>(), issues: HistoryIssue[] = []
  const terminalStates = new Map<string, number>(), exclusionReasons = new Map<string, number>(), incompleteReasons = new Map<string, number>(), breakerEvents = new Map<string, number>()
  const increment = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1)
  const sorted = (counts: Map<string, number>) => Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)))
  let runs = 0, scannedShards = 0, unknownUsageSessions = 0, salvagedSessions = 0
  const subtotal = emptyUsage(), availableCategories = new Set<typeof tokenCategories[number]>()
  let unknownReason: string | undefined, settledRuns = 0
  const steps = { known: 0, unavailableSessions: 0 }, returnedLineSpans = { records: 0, lines: 0, unavailableRecords: 0 }
  const cappedEvidence = { acceptedOutputs: 0, breakerEvents: 0 }
  for (const name of (await names(directory)).filter((name) => shardName.test(name))) {
    const path = join(directory, name)
    const shard = await scanShard(path, (event, integrity) => {
      if (event.kind === "shard-sealed") return
      const key = semanticKey(event), eventDigest = hashJson(event), previous = seen.get(key)
      if (previous) {
        if (previous.eventDigest !== eventDigest || previous.originalDigest !== integrity.originalDigest) issues.push({ path, code: "conflict", line: 0 })
        return
      }
      seen.set(key, { eventDigest, originalDigest: integrity.originalDigest })
      if (event.kind === "run-finished" || event.kind === "run-failed-before-snapshot") completed.add(event.evidence.runId)
      const at = event.kind === "run-started" ? event.at : event.kind === "run-finished" || event.kind === "run-failed-before-snapshot" ? event.evidence.at : undefined
      if (at === undefined || since !== undefined && Date.parse(at) < since) return
      if (event.kind === "run-started") { started.add(event.runId); return }
      if (event.kind === "run-failed-before-snapshot") { increment(terminalStates, "failed-before-snapshot"); return }
      if (event.kind !== "run-finished") return
      const { result, sessions, runtimeEvidence } = event.evidence
      runs++
      increment(terminalStates, result.status)
      for (const { reason } of result.coverage.excludedPaths) increment(exclusionReasons, reason)
      for (const { reason } of result.coverage.incompletePaths) increment(incompleteReasons, reason)
      const settled = result.usage.kind === "known" ? result.usage : result.usage.settled
      if (result.usage.kind === "unknown") unknownReason ??= result.usage.reason
      if (settled) settledRuns++
      for (const key of tokenCategories) {
        subtotal.missing[key] += settled?.missing[key] ?? 1
        if (settled?.[key] != null) { subtotal[key] = (subtotal[key] ?? 0) + settled[key]; availableCategories.add(key) }
      }
      for (const session of sessions) {
        if (session.usage.kind === "unknown") unknownUsageSessions++
        if (session.salvage?.kind === "accepted") salvagedSessions++
        steps.known += session.steps?.count ?? 0
        if (session.steps?.count == null) steps.unavailableSessions++
      }
      for (const { firstLine, lastLine } of runtimeEvidence?.readBudget.records ?? []) {
        if (firstLine !== null && lastLine !== null) { returnedLineSpans.records++; returnedLineSpans.lines += lastLine - firstLine + 1 }
        if (firstLine === null) returnedLineSpans.unavailableRecords++
      }
      for (const { kind } of runtimeEvidence?.breakerEvents ?? []) increment(breakerEvents, kind)
      if (runtimeEvidence?.acceptedOutputsCapped) cappedEvidence.acceptedOutputs++
      if (runtimeEvidence?.breakerEventsCapped) cappedEvidence.breakerEvents++
    })
    scannedShards++
    issues.push(...shard.issues)
  }
  subtotal.evidence = runs ? "aggregate" : "no-requests"
  for (const key of tokenCategories) if (runs && !availableCategories.has(key)) subtotal[key] = null
  const usage: Usage = unknownReason === undefined ? subtotal : { kind: "unknown", reason: unknownReason, ...(settledRuns ? { settled: subtotal } : {}) }
  return {
    runs, terminalStates: sorted(terminalStates), unfinishedRuns: [...started].filter((id) => !completed.has(id)).length,
    exclusionReasons: sorted(exclusionReasons), incompleteReasons: sorted(incompleteReasons), usage, unknownUsageSessions,
    steps, returnedLineSpans, salvagedSessions, breakerEvents: sorted(breakerEvents), cappedEvidence, issues, scannedShards,
  }
}
