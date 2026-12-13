import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { requestLimits } from "../src/budget-policy"
import { MODEL_ADMISSION_MS, breakerPolicy } from "../src/runtime/request-policy"

const TLA_TOOLS_VERSION = "1.7.4"
const TLA_TOOLS_SHA1 = "bee4a54f3ee3d4afc347c3240ec2d9e93b075104"
const TLA_TOOLS_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLA_TOOLS_VERSION}/tla2tools.jar`
const modelDirectory = join(import.meta.dir, "../.claude/skills/verify-request-policy")
const cacheBase = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache")
const jarPath = join(cacheBase, "ai-code-review", `tla2tools-${TLA_TOOLS_VERSION}.jar`)

function sha1(bytes: Uint8Array): string {
  return createHash("sha1").update(bytes).digest("hex")
}

async function ensureTlaTools(): Promise<void> {
  try {
    const cached = await readFile(jarPath)
    if (sha1(cached) === TLA_TOOLS_SHA1) return
    await rm(jarPath, { force: true })
  } catch { /* Download a missing cache entry. */ }

  await mkdir(join(cacheBase, "ai-code-review"), { recursive: true })
  const response = await fetch(TLA_TOOLS_URL, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`TLA+ Tools download failed with HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actual = sha1(bytes)
  if (actual !== TLA_TOOLS_SHA1) throw new Error(`TLA+ Tools checksum mismatch: expected ${TLA_TOOLS_SHA1}, got ${actual}`)
  const temporaryJar = `${jarPath}.${process.pid}.tmp`
  await writeFile(temporaryJar, bytes, { mode: 0o600 })
  await rename(temporaryJar, jarPath)
}

function runCommand(command: string, args: string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 120_000 })
  if (result.error) throw result.error
  if (result.status === null) throw new Error(`${command} terminated without an exit code`)
  return { exitCode: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` }
}

function runTlc(configName: string, metadataDirectory: string, directory = modelDirectory) {
  return runCommand("java", [
    "-XX:+UseParallelGC", "-cp", jarPath, "tlc2.TLC", "-workers", "1", "-metadir", metadataDirectory,
    "-config", configName, configName.replace(/\.cfg$/u, ""),
  ], directory)
}

function replaceOnce(source: string, before: string, after: string): string {
  if (source.split(before).length !== 2) throw new Error(`sensitivity mutation needs exactly one match: ${before}`)
  return source.replace(before, after)
}

await ensureTlaTools()
const evidenceDirectory = await mkdtemp(join(tmpdir(), "request-policy-tlc-"))
const repositoryDirectory = join(import.meta.dir, "..")
const summary: { name: string; exitCode: number; expected: "pass" | "counterexample" | "test failure" }[] = []
try {
  const model = await readFile(join(modelDirectory, "RequestPolicy.tla"), "utf8")
  const config = await readFile(join(modelDirectory, "RequestPolicy.cfg"), "utf8")
  const phaseConfig = await readFile(join(modelDirectory, "RequestPolicy-phase.cfg"), "utf8")
  const brokenConfig = await readFile(join(modelDirectory, "RequestPolicy-broken.cfg"), "utf8")
  for (const settings of [config, phaseConfig, brokenConfig]) {
    if (!settings.includes(`AdmissionSeconds = ${requestLimits.sendAdmissionMs / 1_000}\n`) ||
        !settings.includes(`RequestSeconds = ${requestLimits.requestMs / 1_000}\n`) ||
        MODEL_ADMISSION_MS !== requestLimits.sendAdmissionMs) {
      throw new Error("model timing constants no longer match production request limits")
    }
  }

  const checkModel = async (name: string, configuration: string, source: string, markers: string[] = [], moduleName = "RequestPolicy") => {
    const directory = join(evidenceDirectory, name)
    await mkdir(directory)
    await writeFile(join(directory, `${moduleName}.tla`), source)
    await writeFile(join(directory, `${moduleName}.cfg`), configuration)
    const result = runTlc(`${moduleName}.cfg`, join(directory, "states"), directory)
    await writeFile(join(evidenceDirectory, `${name}.out`), result.output)
    const expected = markers.length === 0 ? "pass" : "counterexample"
    summary.push({ name, exitCode: result.exitCode, expected })
    const valid = expected === "pass"
      ? result.exitCode === 0 && result.output.includes("Model checking completed. No error has been found.")
      : result.exitCode !== 0 && result.output.includes("Invariant PolicyInvariant is violated") &&
        markers.every((marker) => result.output.includes(marker))
    if (!valid) throw new Error(`${name} did not produce its expected ${expected}; read ${name}.out`)
    console.log(`PASS ${name}: ${expected}; ${result.output.match(/^\d+ states generated.*$/m)?.[0] ?? "see output"}`)
  }

  await checkModel("passing", config, model)
  await checkModel("phase-bound", phaseConfig, model)
  const concurrentModel = await readFile(join(modelDirectory, "ConcurrentSessions.tla"), "utf8")
  const concurrentConfig = await readFile(join(modelDirectory, "ConcurrentSessions.cfg"), "utf8")
  await checkModel("concurrent-sessions", concurrentConfig, concurrentModel, [], "ConcurrentSessions")
  await checkModel("concurrent-shared-registration", concurrentConfig, replaceOnce(concurrentModel,
    "registry EXCEPT ![i] = Stage(i)", "registry EXCEPT ![1] = Stage(i)"), ["registry"], "ConcurrentSessions")
  await checkModel("broken", brokenConfig, model, ["wireAttempts = 4", "approvals = 3"])
  await checkModel("unbounded-attempt-deadline", phaseConfig, replaceOnce(model,
    "AttemptDeadlineForSend == Min(SessionDeadline, s.now + RequestSeconds)",
    "AttemptDeadlineForSend == s.now + RequestSeconds"), ["attemptDeadline |-> 60"])
  await checkModel("borrowed-phase", phaseConfig, replaceOnce(model,
    "!.sessionDeadline = SessionDeadline", "!.sessionDeadline = s.activeDeadline"), ["sessionDeadline |-> 90"])
  await checkModel("skipped-backoff", config, replaceOnce(model,
    's.phase = "backoff" /\\ s.now >= s.backoffUntil', 's.phase = "backoff"'), ["delaySafe |-> FALSE"])
  await checkModel("skipped-readmission", config, replaceOnce(model,
    "s.now + AdmissionSeconds <= AttemptDeadlineForSend /\\ (NextAttempt = 1 \\/ s.retrying)",
    "(NextAttempt > 1 \\/ s.now + AdmissionSeconds <= AttemptDeadlineForSend) /\\ (NextAttempt = 1 \\/ s.retrying)"),
    ["admissionSafe |-> FALSE", "wireAttempts = 2"])

  const breakerModel = await readFile(join(modelDirectory, "CircuitBreaker.tla"), "utf8")
  const breakerConfig = await readFile(join(modelDirectory, "CircuitBreaker.cfg"), "utf8")
  for (const [constant, value] of [["FailureThreshold", breakerPolicy.failureThreshold], ["FailureWindow", breakerPolicy.failureWindowMs / 1_000], ["Cooldown", breakerPolicy.cooldownMs / 1_000]] as const) {
    if (!breakerConfig.includes(`${constant} = ${value}\n`)) throw new Error("breaker model constants differ from production")
  }
  await checkModel("circuit-breaker", breakerConfig, breakerModel, [], "CircuitBreaker")
  for (const mutation of [
    { name: "breaker-429-trips", before: 'Qualifies(c) == c \\in {"transport", "timeout", "server-error"}', after: 'Qualifies(c) == c \\in {"transport", "timeout", "server-error", "rate-limit"}', marker: 'rateSafe |-> FALSE' },
    { name: "breaker-two-probes", before: 'breakers[r].mode = "closed" \\/ (breakers[r].mode = "open" /\\ now >= breakers[r].until)', after: 'breakers[r].mode = "closed" \\/ now >= breakers[r].until', marker: 'probeSafe |-> FALSE' },
    { name: "breaker-double-failure", before: 'fresh == n \\notin seen', after: 'fresh == TRUE', marker: 'dedupSafe |-> FALSE' },
    { name: "breaker-mixed-route", before: 'RouteKey(i) == Route(i)', after: 'RouteKey(i) == 1', marker: 'routeSafe |-> FALSE' },
    { name: "breaker-deadline", before: '/\\ now + AdmissionSeconds <= Deadline(i)\n', after: '/\\ TRUE\n', marker: 'deadlineSafe |-> FALSE' },
    { name: "breaker-late-failure-evicts-probe", before: 'breakers[r].mode = "closed" /\\ Len(failures)', after: 'Len(failures)', marker: 'ownershipSafe |-> FALSE' },
    { name: "breaker-headers-close", before: 'Headers(i) ==\n /\\ state[i].phase = "flight"\n /\\ breakers\' = breakers', after: 'Headers(i) ==\n /\\ state[i].phase = "flight"\n /\\ breakers\' = CloseProbe(i)', marker: 'completionSafe |-> FALSE' },
    { name: "breaker-eof-close", before: 'BodyEOF(i) ==\n /\\ state[i].phase = "headers"\n /\\ breakers\' = breakers', after: 'BodyEOF(i) ==\n /\\ state[i].phase = "headers"\n /\\ breakers\' = CloseProbe(i)', marker: 'completionSafe |-> FALSE' },
    { name: "breaker-missing-next-call-release", before: ' /\\ breakers\' = IF state[i].phase = "eof" THEN CloseProbe(i) ELSE breakers\n /\\ state\' = [state EXCEPT ![i].phase = "ready"]', after: ' /\\ breakers\' = breakers\n /\\ state\' = [state EXCEPT ![i].phase = "ready"]', marker: 'continuationSafe |-> FALSE' },
    { name: "breaker-missing-settlement-release", before: ' /\\ breakers\' = IF state[i].phase = "eof" THEN CloseProbe(i) ELSE breakers\n /\\ state\' = IF state[i].phase = "eof"', after: ' /\\ breakers\' = breakers\n /\\ state\' = IF state[i].phase = "eof"', marker: 'settlementSafe |-> FALSE' },
    { name: "breaker-cancellation-closes", before: ' /\\ breakers\' = ReleaseProbe(i)', after: ' /\\ breakers\' = CloseProbe(i)', marker: 'cancellationSafe |-> FALSE' },
  ]) await checkModel(mutation.name, breakerConfig, replaceOnce(breakerModel, mutation.before, mutation.after), [mutation.marker], "CircuitBreaker")

  const tests = runCommand(process.execPath, ["--no-env-file", "test", "src/runtime/request-policy.test.ts"], repositoryDirectory)
  await writeFile(join(evidenceDirectory, "product-tests.out"), tests.output)
  summary.push({ name: "product-tests", exitCode: tests.exitCode, expected: "pass" })
  if (tests.exitCode !== 0) throw new Error("the real request-policy tests failed; read product-tests.out")
  console.log("PASS product-tests: current request hooks")

  // Mutate disposable source copies, never the checkout. The real hook tests
  // must reject the same cap and deadline defects used by the model checks.
  const sourcePath = "src/runtime/request-policy.ts"
  const source = await readFile(join(repositoryDirectory, sourcePath), "utf8")
  const mutations = [
    { name: "product-fourth-attempt", source: replaceOnce(replaceOnce(source,
      "const MAX_ATTEMPTS = 3", "const MAX_ATTEMPTS = 4"),
      "const RETRY_DELAYS_MS = [1_000, 2_000]", "const RETRY_DELAYS_MS = [1_000, 2_000, 3_000]"),
      failure: "(fail) per-call attempt cap > a fourth wire attempt" },
    { name: "product-unbounded-attempt-deadline", source: replaceOnce(source,
      "const attemptDeadline = Math.min(now() + limits.requestMs, state.deadlineEpochMs)",
      "const attemptDeadline = now() + limits.requestMs"),
      failure: "(fail) request admission > each retry gets a fresh request deadline" },
    { name: "product-borrowed-phase", source: replaceOnce(source,
      "phases.set(sessionId, { ...phase })", "phases.set(sessionId, phase)"),
      failure: "(fail) request admission > a late request cannot borrow" },
    { name: "product-skipped-readmission", source: replaceOnce(source,
      "if (now() + limits.sendAdmissionMs > attemptDeadline)", "if (attempt === 1 && now() + limits.sendAdmissionMs > attemptDeadline)"),
      failure: "(fail) request admission > a retry rechecks send admission after backoff" },
    { name: "product-breaker-429", source: replaceOnce(source,
      '["transport", "timeout", "server-error"].includes(failureClass)', '["transport", "timeout", "server-error", "rate-limit"].includes(failureClass)'),
      failure: "(fail) shared route breaker > 429 and terminal" },
    { name: "product-breaker-two-probes", source: replaceOnce(source,
      'breaker.state === "half-open" || breaker.state === "open" && now() < breaker.until', 'breaker.state === "open" && now() < breaker.until'),
      failure: "(fail) shared route breaker > three distinct failures" },
    { name: "product-breaker-double-failure", source: replaceOnce(source, 'if (counted.has(record)) return', 'if (false) return'),
      failure: "(fail) shared route breaker > three distinct failures" },
    { name: "product-breaker-late-failure-evicts-probe", source: replaceOnce(source,
      'breaker.state === "closed" && breaker.failures.length', 'breaker.failures.length'),
      failure: "(fail) shared route breaker > a late qualifying failure preserves the active half-open probe" },
    { name: "product-breaker-mixed-route", source: replaceOnce(source,
      'JSON.stringify([route.providerId, route.endpoint, route.id])', 'JSON.stringify([route.providerId, route.endpoint])'),
      failure: "(fail) shared route breaker > three distinct failures" },
    { name: "product-breaker-headers-close", source: replaceOnce(source,
      'const reader = event.response.body.getReader()', 'releaseProbe(record, true)\n          const reader = event.response.body.getReader()'),
      failure: "(fail) shared route breaker > headers and body EOF retain the half-open probe until final settlement" },
    { name: "product-breaker-eof-close", source: replaceOnce(source,
      'if (next.done) { bodiesComplete.add(record); controller.close() }', 'if (next.done) { bodiesComplete.add(record); releaseProbe(record, true); controller.close() }'),
      failure: "(fail) shared route breaker > headers and body EOF retain the half-open probe until final settlement" },
    { name: "product-breaker-missing-next-call-release", source: replaceOnce(source,
      'if (previous && bodiesComplete.has(previous) && !previous.failureClass) releaseProbe(previous, true)', ''),
      failure: "(fail) shared route breaker > the next model request closes an EOF-complete probe before session settlement" },
    { name: "product-breaker-missing-settlement-release", source: replaceOnce(source,
      'if (breaker.probe?.sessionId === sessionId && bodiesComplete.has(breaker.probe) && !breaker.probe.failureClass) releaseProbe(breaker.probe, true)', ''),
      failure: "(fail) shared route breaker > headers and body EOF retain the half-open probe until final settlement" },
    { name: "product-breaker-cancellation-closes", source: replaceOnce(source,
      'if (breaker.probe?.sessionId === sessionId) releaseProbe(breaker.probe, false)', 'if (breaker.probe?.sessionId === sessionId) releaseProbe(breaker.probe, true)'),
      failure: "(fail) shared route breaker > cancellation releases a probe with cooldown instead of successful closure (session)" },
  ]
  for (const mutation of mutations) {
    const directory = join(evidenceDirectory, mutation.name)
    await mkdir(directory)
    for (const [command, args] of [
      ["cp", ["-R", join(repositoryDirectory, "src"), directory]],
      ["ln", ["-s", join(repositoryDirectory, "node_modules"), join(directory, "node_modules")]],
    ] satisfies [string, string[]][]) {
      const copied = runCommand(command, args, repositoryDirectory)
      if (copied.exitCode !== 0) throw new Error(`${command} failed: ${copied.output}`)
    }
    await writeFile(join(directory, sourcePath), mutation.source)
    const result = runCommand(process.execPath, ["--no-env-file", "test", "src/runtime/request-policy.test.ts"], directory)
    await writeFile(join(evidenceDirectory, `${mutation.name}.out`), result.output)
    summary.push({ name: mutation.name, exitCode: result.exitCode, expected: "test failure" })
    if (result.exitCode === 0 || !result.output.includes(mutation.failure)) {
      throw new Error(`${mutation.name} did not fail the expected real-hook test; read ${mutation.name}.out`)
    }
    console.log(`PASS ${mutation.name}: expected real-hook test failure`)
  }
  await writeFile(join(evidenceDirectory, "summary.json"), JSON.stringify(summary, null, 2))
  console.log(`request-policy TLC check passed; TLC output retained at ${evidenceDirectory}`)
} catch (error) {
  console.error(`TLC evidence retained at ${evidenceDirectory}`)
  throw error
}
