import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAutoRunPath, openJournal, pruneReviewHistory, readHistory, resolveStoreLocation, type StoreEvent } from "./local-store"
import { hashJson, hashText } from "./canonical-json"
import { unavailableUsage } from "./usage"

const scratch: string[] = []
async function setup() {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "history-test-"))
  scratch.push(directory)
  const location = await resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: join(directory, "store") }, forbiddenCheckouts: [] })
  return { directory, location }
}
afterEach(async () => { await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const event = (runId: string = randomUUID()): Extract<StoreEvent, { kind: "run-started" }> => ({ kind: "run-started", runId, at: "2026-12-07T00:00:00Z", repository: { path: "/synthetic" }, versions: {} })
async function write(location: Awaited<ReturnType<typeof setup>>["location"], events: StoreEvent[] = [event()]) {
  const writer = await openJournal({ location, scope: { kind: "review" }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
  for (const item of events) await writer.append(item)
  await writer.close()
  return writer
}

test("root admission rejects Git directories, worktree files, symlinks, forbidden trees and public roots before creating children", async () => {
  const { directory } = await setup()
  for (const kind of ["git-directory", "git-file", "symlink", "forbidden", "public"] as const) {
    const parent = join(directory, kind)
    await mkdir(parent, { mode: 0o700 })
    let root = join(parent, "store")
    if (kind === "git-directory") await mkdir(join(parent, ".git"))
    if (kind === "git-file") await writeFile(join(parent, ".git"), "gitdir: /some/worktree")
    if (kind === "symlink") { await symlink(parent, join(directory, "linked")); root = join(directory, "linked", "store") }
    if (kind === "public") { root = parent; await chmod(parent, 0o755) }
    await expect(resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: root }, forbiddenCheckouts: kind === "forbidden" ? [parent] : [] })).rejects.toThrow()
    expect(await readdir(parent)).toEqual(kind.startsWith("git-") ? [".git"] : [])
  }
})

test("auto run paths are unique, private, outside checkouts, and leave the final directory uncreated", async () => {
  const { location } = await setup()
  const at = new Date("2026-12-09T03:04:05.678Z")
  const firstId = randomUUID(), secondId = randomUUID()
  const first = await createAutoRunPath({ location, runId: firstId, at })
  const second = await createAutoRunPath({ location, runId: secondId, at })
  const runs = join(location.root, "runs")
  expect(first).toMatch(new RegExp(`${join(runs, "20261209T030405Z-")}[0-9a-f]{12}$`))
  expect(second).not.toBe(first)
  expect((await lstat(location.root)).mode & 0o777).toBe(0o700)
  expect((await lstat(runs)).mode & 0o777).toBe(0o700)
  await expect(lstat(first)).rejects.toThrow()
})

test("durable private frames survive fresh reads, redact secrets and seal once", async () => {
  const { location } = await setup()
  const writer = await openJournal({ location, scope: { kind: "review" }, secrets: ["ACTIVE-SENTINEL"], deadlineEpochMs: Date.now() + 30_000 })
  await writer.append({ ...event(), versions: { secret: "ACTIVE-\x07SENTINEL", nested: ["ghp_abcdefghijklmnopqrstuvwxyz"] } })
  await writer.close(); await writer.close()
  await expect(writer.append(event())).rejects.toThrow()
  const directory = join(location.root, "journals", "review")
  const path = join(directory, (await readdir(directory))[0]!)
  expect((await lstat(location.root)).mode & 0o777).toBe(0o700)
  expect((await lstat(directory)).mode & 0o777).toBe(0o700)
  expect((await lstat(path)).mode & 0o777).toBe(0o600)
  const bytes = await readFile(path, "utf8")
  expect(bytes).not.toContain("SENTINEL")
  expect(bytes).not.toContain("ghp_")
  const frames = bytes.trim().split("\n").map((line) => JSON.parse(line))
  expect(frames[0].version).toBe(4)
  expect(frames[0].redacted).toBe(true)
  expect(frames.at(-1).event.kind).toBe("shard-sealed")
  const snapshot = await readHistory({ location, query: { kind: "runs" } })
  expect(snapshot.issues).toEqual([])
  expect(snapshot.records).toHaveLength(1)
  expect(snapshot.redactions).toHaveLength(1)
  expect(snapshot.redactions[0]?.originalDigest).toBe(frames[0].originalDigest)
  expect((await readHistory({ location, query: { kind: "runs" } })).digest).toBe(snapshot.digest)
})

test("unsafe secret replacement and oversized frames fail before writing and permit later valid appends", async () => {
  const { location } = await setup()
  const secret = randomUUID()
  const writer = await openJournal({ location, scope: { kind: "review" }, secrets: [secret], deadlineEpochMs: Date.now() + 30_000 })
  await expect(writer.append(event(secret))).rejects.toThrow("secret-rejected")
  await expect(writer.append({ ...event(), versions: "x".repeat(4 * 1024 * 1024) })).rejects.toThrow("4 MiB")
  await writer.append(event()); await writer.close()
  expect((await readHistory({ location, query: { kind: "runs" } })).records).toHaveLength(1)
})

test("a damaged complete row quarantines only its suffix while an incomplete tail preserves the committed prefix", async () => {
  const { location } = await setup()
  await write(location, [event(), event(), event()])
  const directory = join(location.root, "journals", "review")
  const path = join(directory, (await readdir(directory))[0]!)
  const lines = (await readFile(path, "utf8")).split("\n")
  lines[1] = "damaged complete row"
  await writeFile(path, lines.join("\n"), { mode: 0o600 })
  await write(location, [event()])
  let result = await readHistory({ location, query: { kind: "runs", limit: 20 } })
  expect(result.records).toHaveLength(2)
  expect(result.issues.some(({ code, line }) => code === "damaged-frame" && line === 2)).toBe(true)
  await writeFile(path, `${lines[0]}\n{unfinished`, { mode: 0o600 })
  result = await readHistory({ location, query: { kind: "runs", limit: 20 } })
  expect(result.records).toHaveLength(2)
  expect(result.issues.map(({ code }) => code)).toEqual(["incomplete-tail"])
})

test("review reads stop at the newest selected shard and eval journals remain separate", async () => {
  const { location } = await setup()
  await write(location)
  const latest = event()
  await write(location, [latest])
  const batchId = randomUUID()
  const writer = await openJournal({ location, scope: { kind: "eval", batchId }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
  await writer.append({ kind: "batch-started", batch: { batchId, suite: "dev" } }); await writer.close()
  const reviews = await readHistory({ location, query: { kind: "runs", limit: 1 } })
  expect(reviews.scannedShards).toBe(1)
  expect(reviews.records).toHaveLength(1)
  expect(reviews.records[0]).toEqual(latest)
  const batch = await readHistory({ location, query: { kind: "batch", batchId } })
  expect(batch.records).toEqual([{ kind: "batch-started", batch: { batchId, suite: "dev" } }])
})

test("unsupported versions and conflicting semantic IDs remain visible as errors", async () => {
  const { location } = await setup()
  const same = event()
  await write(location, [same])
  await write(location, [{ ...same, versions: { changed: true } }])
  expect((await readHistory({ location, query: { kind: "runs" } })).issues.some(({ code }) => code === "conflict")).toBe(true)
  const directory = join(location.root, "journals", "review")
  const path = join(directory, (await readdir(directory))[0]!)
  const lines = (await readFile(path, "utf8")).split("\n")
  expect(JSON.parse(lines[0]!).version).toBe(4)
  lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), version: 3 })
  await writeFile(path, lines.join("\n"), { mode: 0o600 })
  expect((await readHistory({ location, query: { kind: "runs" } })).issues.some(({ code }) => code === "unsupported-version")).toBe(true)
})

test("pruning defaults to dry-run, preserves keep-min and active shards, and never deletes eval", async () => {
  const { location } = await setup()
  for (let index = 0; index < 4; index++) await write(location)
  const active = await openJournal({ location, scope: { kind: "review" }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
  await active.append(event())
  const batchId = randomUUID()
  const pinned = await openJournal({ location, scope: { kind: "eval", batchId }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
  await pinned.append({ kind: "batch-started", batch: { batchId } }); await pinned.close()
  const pinnedBefore = await readHistory({ location, query: { kind: "batch", batchId } })
  const options = { olderThanDays: 0, maxSizeBytes: 0, keepMin: 2 }
  const preview = await pruneReviewHistory({ location, options })
  expect(preview.applied).toBe(false)
  expect(preview.plan).toHaveLength(2)
  expect(preview.summary.review.unsealedShards).toBe(1)
  expect(preview.summary.eval.shards).toBe(1)
  const applied = await pruneReviewHistory({ location, options: { ...options, apply: true } })
  expect(applied.deleted).toHaveLength(2)
  expect(applied.errors).toEqual([])
  expect((await readdir(join(location.root, "journals", "review"))).length).toBe(3)
  expect((await readHistory({ location, query: { kind: "batch", batchId } })).digest).toBe(pinnedBefore.digest)
  expect((await pruneReviewHistory({ location, options: { ...options, apply: true } })).deleted).toEqual([])
  await active.close()
})

test("old crash orphans can be pruned while symlink substitutions are rejected", async () => {
  const { location, directory } = await setup()
  await write(location)
  const root = join(location.root, "journals", "review")
  const path = join(root, (await readdir(root))[0]!)
  const lines = (await readFile(path, "utf8")).split("\n")
  await writeFile(path, `${lines[0]}\n{unfinished`, { mode: 0o600 })
  await utimes(path, new Date(0), new Date(0))
  expect((await pruneReviewHistory({ location, options: { keepMin: 0, olderThanDays: 0 } })).plan[0]?.reason).toBe("orphan-unsealed")
  await rm(path)
  await writeFile(join(directory, "outside"), "private", { mode: 0o600 })
  await symlink(join(directory, "outside"), path)
  await expect(pruneReviewHistory({ location, options: { apply: true } })).rejects.toThrow()
  expect(await readFile(join(directory, "outside"), "utf8")).toBe("private")
})

test("eight subprocess writers preserve >8 KiB frames and SIGKILL leaves only an incomplete EOF tail", async () => {
  const { location } = await setup()
  const script = join(import.meta.dir, "verification", "history-writer.ts")
  const killed = Bun.spawn([process.execPath, script, location.root, "crash"], { stdout: "pipe", stderr: "pipe" })
  const reader = killed.stdout.getReader()
  const ready = await reader.read()
  expect(new TextDecoder().decode(ready.value)).toContain("ready")
  const children = Array.from({ length: 7 }, () => Bun.spawn([process.execPath, script, location.root], { stdout: "pipe", stderr: "pipe" }))
  killed.kill("SIGKILL")
  await killed.exited
  expect(await Promise.all(children.map((child) => child.exited))).toEqual(Array(7).fill(0))
  const snapshot = await readHistory({ location, query: { kind: "runs", limit: 100 } })
  expect(snapshot.records).toHaveLength(40)
  expect(snapshot.issues.map(({ code }) => code)).toEqual(["incomplete-tail"])
}, 30_000)

test("unsafe permission errors name the path and octal mode with a private-directory override", async () => {
  const { directory, location } = await setup()
  await mkdir(location.root, { mode: 0o700 })
  await chmod(location.root, 0o755)
  await expect(resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: location.root }, forbiddenCheckouts: [] })).rejects.toThrow(`history root must have private 0700 permissions: ${location.root} has mode 0755; set REVIEW_HISTORY_DIRECTORY=<private-0700-path>`)
  expect((await lstat(location.root)).mode & 0o777).toBe(0o755)
  await chmod(location.root, 0o700)
  const journals = join(location.root, "journals")
  await mkdir(journals, { mode: 0o700 }); await chmod(journals, 0o755)
  await expect(openJournal({ location, scope: { kind: "review" }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })).rejects.toThrow(`managed history directories must have private 0700 permissions: ${journals} has mode 0755; set REVIEW_HISTORY_DIRECTORY=<private-0700-path>`)
  expect((await lstat(journals)).mode & 0o777).toBe(0o755)
  expect(await readdir(directory)).toEqual(["store"])
})

test("frame v4 retains bounded runtime capacity flags and salvage digest without duplicate text", async () => {
  const { historyRuntimeEvidenceSchema, historySessionsSchema } = await import("./history-wire")
  const { unavailableUsage } = await import("./usage")
  const { hashJson } = await import("./canonical-json")
  const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
  const digest = "c".repeat(64)
  const output = { sessionId: "session", promptDigest: digest, snapshot, phase: "discover" as const, candidateIds: [], callId: "call", text: "accepted" }
  const runtimeEvidence = { readBudget: { consumedBytes: 0, truncated: false, exhausted: false, records: [] }, acceptedOutputs: Array.from({ length: 24 }, (_, index) => ({ ...output, sessionId: index === 0 ? "session" : `session-${index}`, callId: `call-${index}` })), acceptedOutputsCapped: false, breakerPolicy: null, breakerEvents: [], breakerEventsCapped: false }
  expect(historyRuntimeEvidenceSchema.safeParse(runtimeEvidence).success).toBe(true)
  expect(historyRuntimeEvidenceSchema.safeParse({ ...runtimeEvidence, acceptedOutputs: [...runtimeEvidence.acceptedOutputs, output] }).success).toBe(false)
  const { acceptedOutputsCapped, ...missingFlag } = runtimeEvidence
  expect(historyRuntimeEvidenceSchema.safeParse(missingFlag).success).toBe(false)
  const { breakerEventsCapped, ...missingBreakerFlag } = runtimeEvidence
  expect(historyRuntimeEvidenceSchema.safeParse(missingBreakerFlag).success).toBe(false)
  const salvage = { kind: "accepted" as const, sessionId: "session", promptDigest: digest, snapshot, candidateIds: [], callIds: ["call-0"], textDigest: hashText(output.text) }
  const sessions = [{ name: "discover", sessionID: "session", status: "timeout", code: "discovery-timeout", error: "deadline", usage: unavailableUsage(), salvage }]
  expect(historySessionsSchema.safeParse(sessions).success).toBe(true)
  expect(historySessionsSchema.safeParse([{ ...sessions[0], salvage: { ...salvage, text: "duplicate" } }]).success).toBe(false)
  const { location } = await setup(), runId = randomUUID()
  const result = { runId, snapshot, scope: null, status: "partial" as const, skip: null, issues: [], coverage: { includedPaths: [], excludedPaths: [], incompletePaths: [{ path: "runtime/discovery", reason: "unfinished" as const }], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: [] }, stageErrors: [], usage: unavailableUsage(), versions: { program: digest, sdk: "2.2.7", config: digest, discoverPrompt: digest, verifyPrompt: digest }, durationMs: 1 }
  const writer = await openJournal({ location, scope: { kind: "review" }, secrets: [], deadlineEpochMs: Date.now() + 30_000 })
  await writer.append({ kind: "run-finished", evidence: { runId, at: "2026-12-11T00:00:00Z", repository: { path: "/synthetic" }, result, resultDigest: hashJson(result), candidates: [], verifications: [], configuration: {}, timing: {}, sessions: historySessionsSchema.parse(sessions), candidateOccurrences: [], runtimeEvidence: historyRuntimeEvidenceSchema.parse(runtimeEvidence), terminalFailure: "budget-truncated" } })
  await writer.close()
  const stored = await readHistory({ location, query: { kind: "runs" } })
  expect(stored.issues).toEqual([])
  expect(stored.records[0]).toMatchObject({ kind: "run-finished", evidence: { runtimeEvidence, sessions } })
  const { historyTelemetry } = await import("./local-store")
  const telemetry = await historyTelemetry({ location, since: "2026-12-11" })
  expect(telemetry).toMatchObject({ runs: 1, terminalStates: { partial: 1 }, incompleteReasons: { unfinished: 1 }, salvagedSessions: 1,
    steps: { known: 0, unavailableSessions: 1 }, usage: { kind: "known", uncachedInput: null, missing: { uncachedInput: 1 } } })
  expect((await historyTelemetry({ location, since: "2026-12-12" })).runs).toBe(0)
})

test("telemetry scans every review shard, filters inclusively, and never repairs an incomplete tail", async () => {
  const { historyTelemetry } = await import("./local-store")
  const { directory, location } = await setup()
  for (let index = 0; index < 22; index++) await write(location, [{ ...event(), at: index === 0 ? "2026-12-01T00:00:00Z" : "2026-12-12T00:00:00Z" }])
  const path = join(location.root, "journals/review", (await readdir(join(location.root, "journals/review")))[0]!)
  await appendFile(path, '{"unfinished":')
  const before = await readFile(path, "utf8")
  const summary = await historyTelemetry({ location, since: "2026-12-12" })
  expect(summary).toMatchObject({ runs: 0, unfinishedRuns: 21, scannedShards: 22, issues: [{ code: "incomplete-tail" }] })
  expect(await readFile(path, "utf8")).toBe(before)
  expect(await readdir(directory)).toEqual(["store"])
})

function salvagedEvent(): Extract<StoreEvent, { kind: "run-finished" }> {
  const runId = randomUUID(), digest = hashText("prompt")
  const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
  const output = { sessionId: "s", promptDigest: digest, snapshot, phase: "discover" as const, candidateIds: [], callId: "call", text: "accepted PRIVATE-OUTPUT" }
  const result = { runId, snapshot, scope: null, status: "partial" as const, skip: null, issues: [], coverage: { includedPaths: [], excludedPaths: [], incompletePaths: [], unverifiedCandidateIds: [], unpublishedCandidateIds: [], notes: [] }, stageErrors: [], usage: unavailableUsage(), versions: { program: digest, sdk: "2.2.7", config: digest, discoverPrompt: digest, verifyPrompt: digest }, durationMs: 1 }
  return { kind: "run-finished", evidence: { runId, at: "2026-12-11T00:00:00Z", repository: { path: "/synthetic" }, result, resultDigest: hashJson(result), candidates: [], verifications: [], configuration: {}, timing: {}, candidateOccurrences: [], terminalFailure: "budget-truncated",
    sessions: [{ name: "discover", sessionID: "s", status: "timeout", code: "discovery-timeout", error: "deadline", usage: unavailableUsage(), salvage: { kind: "accepted", sessionId: "s", promptDigest: digest, snapshot, candidateIds: [], callIds: ["call"], textDigest: hashText(output.text) } }],
    runtimeEvidence: { readBudget: { consumedBytes: 0, truncated: false, exhausted: false, records: [] }, acceptedOutputs: [output], acceptedOutputsCapped: false, breakerPolicy: null, breakerEvents: [], breakerEventsCapped: false } } }
}

test("history rejects unbound salvage and checks original digests before redaction", async () => {
  const { location } = await setup()
  const writer = await openJournal({ location, scope: { kind: "review" }, secrets: ["PRIVATE-OUTPUT"], deadlineEpochMs: Date.now() + 30_000 })
  for (const change of ["callIds", "digest", "sessionID", "status", "capped", "snapshot", "duplicate-call", "phase", "partial-calls"] as const) {
    const item = salvagedEvent(), session = item.evidence.sessions[0]!, salvage = session.salvage
    if (salvage?.kind !== "accepted" || !item.evidence.runtimeEvidence) throw new Error("invalid test fixture")
    if (change === "callIds") salvage.callIds = ["foreign"]
    if (change === "digest") salvage.textDigest = hashText("other")
    if (change === "sessionID") delete session.sessionID
    if (change === "status") item.evidence.sessions = [{ name: session.name, sessionID: session.sessionID, usage: session.usage, salvage, status: "complete", text: "{}" }]
    if (change === "capped") item.evidence.runtimeEvidence.acceptedOutputsCapped = true
    if (change === "snapshot") salvage.snapshot = { ...salvage.snapshot, headSha: "e".repeat(40) }
    if (change === "duplicate-call") salvage.callIds = ["call", "call"]
    if (change === "phase") item.evidence.runtimeEvidence.acceptedOutputs[0]!.phase = "verify"
    if (change === "partial-calls") item.evidence.runtimeEvidence.acceptedOutputs.push({ ...item.evidence.runtimeEvidence.acceptedOutputs[0]!, callId: "extra" })
    await expect(writer.append(item)).rejects.toThrow()
  }
  const valid = salvagedEvent()
  await writer.append(valid); await writer.close()
  const stored = await readHistory({ location, query: { kind: "runs" } })
  expect(stored.issues).toEqual([])
  expect(stored.redactions).toHaveLength(1)
  expect(stored.records[0]).toMatchObject({ kind: "run-finished", evidence: { sessions: valid.evidence.sessions, runtimeEvidence: { acceptedOutputs: [{ text: "accepted [redacted]" }] } } })
})

test("history readers reject forged unredacted salvage receipts even with a valid frame digest", async () => {
  const { location } = await setup()
  await write(location, [salvagedEvent()])
  const directory = join(location.root, "journals/review"), path = join(directory, (await readdir(directory))[0]!)
  const lines = (await readFile(path, "utf8")).trim().split("\n")
  const frame = JSON.parse(lines[0]!)
  frame.event.evidence.sessions[0].salvage.textDigest = hashText("forged")
  frame.originalDigest = hashJson(frame.event)
  const { digest: _digest, ...base } = frame
  await writeFile(path, JSON.stringify({ ...base, digest: hashJson(base) }) + "\n", { mode: 0o600 })
  expect((await readHistory({ location, query: { kind: "runs" } })).issues).toMatchObject([{ code: "damaged-frame", line: 1 }])
})

test.each([true, false])("bounded history scanning rejects an oversized %s-terminated line", async (terminated) => {
  const { location } = await setup()
  await write(location)
  const directory = join(location.root, "journals/review"), path = join(directory, (await readdir(directory))[0]!)
  const first = (await readFile(path, "utf8")).split("\n")[0]!
  await writeFile(path, first + "\n" + "x".repeat(4 * 1024 * 1024 + 1) + (terminated ? "\n" : ""), { mode: 0o600 })
  expect((await readHistory({ location, query: { kind: "runs" } })).issues).toMatchObject([{ code: "damaged-frame", line: 2 }])
  const { historyTelemetry } = await import("./local-store")
  expect(await historyTelemetry({ location, since: "2026-12-12" })).toMatchObject({ runs: 0, issues: [{ code: "damaged-frame", line: 2 }], scannedShards: 1 })
})

test("history shard admission rejects a FIFO before opening it", async () => {
  const { location } = await setup()
  await write(location)
  const directory = join(location.root, "journals/review"), path = join(directory, (await readdir(directory))[0]!)
  await rm(path)
  expect(Bun.spawnSync(["mkfifo", "-m", "600", path]).exitCode).toBe(0)
  await expect(readHistory({ location, query: { kind: "runs" } })).rejects.toThrow("private regular files")
})

test("streaming telemetry retains cross-shard completion and conflict integrity across --since", async () => {
  const { historyTelemetry } = await import("./local-store")
  const { location } = await setup(), finished = salvagedEvent(), oldStart = event(finished.evidence.runId)
  const recent = { ...event(), at: "2026-12-12T00:00:00Z" }
  const earlyFailure: StoreEvent = { kind: "run-failed-before-snapshot", evidence: { runId: recent.runId, at: "2026-12-13T00:00:00Z", repository: recent.repository, code: "failed", message: "failed" } }
  finished.evidence.at = "2026-12-12T00:00:00Z"
  await write(location, [oldStart, recent])
  await write(location, [finished, earlyFailure])
  await write(location, [finished])
  expect(await historyTelemetry({ location, since: "2026-12-12" })).toMatchObject({ runs: 1, unfinishedRuns: 0, terminalStates: { partial: 1, "failed-before-snapshot": 1 }, salvagedSessions: 1, issues: [], scannedShards: 3 })
  await write(location, [{ ...oldStart, versions: { conflicting: true } }])
  expect((await historyTelemetry({ location, since: "2026-12-12" })).issues).toMatchObject([{ code: "conflict" }])
})
