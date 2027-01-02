import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../../package.json"
import { actionCompositeTimeoutMs, verificationTestTimeoutMs } from "./action-cli"

const root = join(import.meta.dir, "../..")
const areas = ["cli", "snapshot", "runtime", "github", "java", "history", "eval", "orchestration"] as const
type Area = (typeof areas)[number]
type Mode = { kind: "local"; areas?: Area[] } | { kind: "live" } | { kind: "doctor"; live: boolean } | { kind: "help" }
const usage = `Usage: bun run verify [--area ${areas.join("|")} | --live]\n       bun run verify doctor [--live]`

function parseArgs(args: string[]): Mode {
  if (args[0] === "--") args = args.slice(1)
  if (args.length === 0) return { kind: "local" }
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return { kind: "help" }
  if (args.length === 1 && args[0] === "--live") return { kind: "live" }
  if (args[0] === "doctor" && (args.length === 1 || (args.length === 2 && args[1] === "--live"))) return { kind: "doctor", live: args.length === 2 }
  const selected: Area[] = []
  for (let index = 0; index < args.length; index += 2) {
    const area = areas.find((name) => name === args[index + 1])
    if (args[index] !== "--area" || !area || selected.includes(area)) throw new Error(usage)
    selected.push(area)
  }
  if (selected.length) return { kind: "local", areas: selected }
  throw new Error(usage)
}

const run = (script: string) => [process.execPath, "run", script]
const test = (...paths: string[]) => [process.execPath, "test", ...paths]

type CommandResult = { exitCode: number; stdout: string; stderr: string }
export type Drive = (name: string, command: string[], overrides?: NodeJS.ProcessEnv, cwd?: string) => Promise<CommandResult>

async function execute(command: string[], env: NodeJS.ProcessEnv, timeout: number, cwd = root): Promise<CommandResult> {
  const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGTERM" })
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { exitCode, stdout, stderr }
}

async function configuredModel() {
  const { loadModelConfiguration } = await import("../runtime/worker-process")
  return loadModelConfiguration()
}

async function installedVersion(name: string): Promise<string> {
  try {
    const manifest: unknown = JSON.parse(await readFile(join(root, "node_modules", name, "package.json"), "utf8"))
    if (manifest && typeof manifest === "object" && "version" in manifest && typeof manifest.version === "string") return manifest.version
  } catch { return "not installed or unreadable" }
  return "invalid manifest"
}

async function doctor(live: boolean): Promise<boolean> {
  const checks: { name: string; ok: boolean; detail: string }[] = []
  checks.push({ name: "bun", ok: Bun.version === pkg.engines.bun, detail: `${Bun.version} (required ${pkg.engines.bun})` })
  for (const [name, expected] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const installed = await installedVersion(name)
    checks.push({ name, ok: installed === expected, detail: `${installed} (required ${expected})` })
  }
  for (const tool of ["git", "java", "javac"]) {
    const result = await execute([tool, "--version"], process.env, 5_000).catch(() => undefined)
    checks.push({ name: tool, ok: result?.exitCode === 0, detail: result?.exitCode === 0 ? (result.stdout || result.stderr).split("\n")[0] : "not runnable" })
  }
  const revision = await execute(["git", "rev-parse", "HEAD"], process.env, 5_000).catch(() => undefined)
  const ok = revision?.exitCode === 0
  checks.push({ name: "checkout", ok, detail: ok ? revision.stdout.trim() : "cannot resolve HEAD" })
  if (live && checks.every(({ ok }) => ok)) {
    const modelReady = await configuredModel().then(() => true, () => false)
    checks.push({ name: "model config", ok: modelReady, detail: modelReady ? "valid shape; connection and key not tested" : "missing or invalid REVIEW_MODEL_* settings; see ENVIRONMENT.md" })
  }
  for (const check of checks) console.log(`${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`)
  return checks.every(({ ok }) => ok)
}

type Check = { name: string; run: () => Promise<void> }

const areaTests: Record<Area, string[]> = {
  cli: ["src/cli.test.ts", "src/verification/cli.test.ts"],
  snapshot: ["src/git-blobs.test.ts", "src/coverage.test.ts", "src/context.test.ts", "src/report.test.ts", "src/fixtures/java-eval.test.ts"],
  runtime: ["src/model-routing.test.ts", "src/rechecks.test.ts", "src/budget.test.ts", "src/runtime/runtime.test.ts", "src/runtime/worker-process.test.ts", "src/runtime/request-policy.test.ts", "src/runtime/scripted-provider.test.ts", "src/runtime/specialists.test.ts", "src/runtime/metering.test.ts"],
  github: ["src/action.test.ts", "src/action-entry.test.ts", "src/cli.test.ts", "src/pr-review.test.ts", "src/handoff.test.ts", "src/github.test.ts", "src/publish.test.ts", "src/churn-guard.test.ts", "src/feedback.test.ts", "scripts/workflows.test.ts", "src/state.test.ts", "src/comment.test.ts"],
  java: ["src/fixtures/java-review.test.ts", "src/fixtures/java-lifecycle.test.ts", "src/fixtures/java-eval.test.ts"],
  history: ["src/redact.test.ts", "src/local-store.test.ts"],
  eval: ["scripts/check-boundaries.test.ts", "src/review-engine.test.ts", "src/eval-metrics.test.ts", "src/eval-external.test.ts", "src/eval-locator.test.ts", "src/eval-trace.test.ts", "src/eval-service-context.test.ts", "src/fixtures/service-context-eval.test.ts", "src/eval.test.ts"],
  orchestration: ["src/orchestration.test.ts", "src/discovery.test.ts", "src/runtime/specialists.test.ts"],
}

function commandCheck(drive: Drive, name: string, argv: string[], overrides?: NodeJS.ProcessEnv): Check {
  return { name, run: async () => {
    const result = await drive(name, argv, overrides)
    if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}; see ${name}.stderr.txt and ${name}.stdout.txt`)
  } }
}

export function localChecks({ selectedAreas, drive, scratch, evidence }: {
  selectedAreas?: Area[]; drive: Drive; scratch: string; evidence: string
}): Check[] {
  const command = (name: string, argv: string[], overrides?: NodeJS.ProcessEnv) => commandCheck(drive, name, argv, overrides)
  const cli = (area: "cli" | "snapshot"): Check => ({ name: area, run: async () => {
    const { verifyReviewCli } = await import("./review-cli")
    await verifyReviewCli({ area, drive, scratch, evidence })
  } })
  const history: Check = { name: "history journey", run: async () => {
    const { verifyHistoryCli } = await import("./history-cli")
    await verifyHistoryCli({ drive, scratch, evidence })
  } }
  const sdk = command("sdk", run("smoke:sdk"))
  const java = command("java", run("smoke:java"))
  if (!selectedAreas) return [command("typecheck", run("typecheck")), command("tests", run("test")), sdk, java, cli("cli"), cli("snapshot"), history]

  const files = [...new Set(selectedAreas.flatMap((area) => areaTests[area]))]
  const checks = [command(selectedAreas.length === 1 ? `${selectedAreas[0]}-tests` : "area-tests", test(...files))]
  if (selectedAreas.includes("runtime")) checks.push(sdk)
  if (selectedAreas.includes("java")) checks.push(java)
  if (selectedAreas.includes("cli")) checks.push(cli("cli"))
  if (selectedAreas.includes("snapshot")) checks.push(cli("snapshot"))
  if (selectedAreas.includes("history")) checks.push(history)
  if (selectedAreas.includes("github")) checks.push(command("github-action-composite", run("src/verification/action-cli.ts"), { REVIEW_VERIFICATION_EVIDENCE_DIRECTORY: evidence }))
  return checks
}

async function verify(mode: Extract<Mode, { kind: "local" | "live" }>): Promise<boolean> {
  const live = mode.kind === "live"
  const apiKey = live ? await configuredModel().then(({ apiKey }) => apiKey, () => {
    throw new Error("missing or invalid REVIEW_MODEL_* settings; run bun run verify doctor --live")
  }) : undefined
  const redact = (text: string) => apiKey ? text.replaceAll(apiKey, "[REDACTED]") : text
  const evidence = await mkdtemp(join(await realpath(tmpdir()), "ai-code-review-verify-"))
  const scratch = join(evidence, "scratch")
  await mkdir(scratch)
  console.log(`Evidence: ${evidence}`)
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: live ? evidence : scratch, REVIEW_HISTORY_DIRECTORY: join(scratch, "history") }
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key]
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" })
  if (!live) Object.assign(env, { REVIEW_MODEL_PROVIDER_ID: "", REVIEW_MODEL_BASE_URL: "", REVIEW_MODEL_ID: "", REVIEW_MODEL_API_KEY: "", REVIEW_VERIFICATION_MODEL_ID: "" })

  const commands: { name: string; argv: string[]; exitCode: number; durationMs: number; stdout: string; stderr: string }[] = []
  const drive: Drive = async (name, argv, overrides, cwd) => {
    const started = Date.now()
    const timeout = live ? 1_000_000 : name === "github-action-composite" ? actionCompositeTimeoutMs
      : name === "tests" || name === "area-tests" ? 2 * verificationTestTimeoutMs
      : name.endsWith("-tests") ? verificationTestTimeoutMs : 120_000
    const result = await execute(argv, { ...env, ...overrides }, timeout, cwd)
      .catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: String(error) }))
    const stdout = `${name}.stdout.txt`
    const stderr = `${name}.stderr.txt`
    await Promise.all([writeFile(join(evidence, stdout), redact(result.stdout)), writeFile(join(evidence, stderr), redact(result.stderr))])
    commands.push({ name, argv, exitCode: result.exitCode, durationMs: Date.now() - started, stdout, stderr })
    return result
  }
  const checks = mode.kind === "live" ? [commandCheck(drive, "model", run("smoke:model")), commandCheck(drive, "acceptance", run("smoke:review"))]
    : localChecks({ selectedAreas: mode.areas, drive, scratch, evidence })
  const results: { name: string; status: "pass" | "fail" | "skipped"; reason?: string }[] = []
  let removedScratch = false
  try {
    for (const check of checks) {
      if (live && results.some(({ status }) => status === "fail")) {
        results.push({ name: check.name, status: "skipped", reason: "model connection check failed" })
        console.log(`SKIP ${check.name}: model connection check failed`)
        continue
      }
      try {
        await check.run()
        results.push({ name: check.name, status: "pass" })
        console.log(`PASS ${check.name}`)
      } catch (error) {
        const reason = redact(error instanceof Error ? error.message : String(error))
        results.push({ name: check.name, status: "fail", reason })
        console.log(`FAIL ${check.name}: ${reason}`)
      }
    }
  } finally {
    try {
      await rm(scratch, { recursive: true, force: true })
      removedScratch = true
    } finally {
      await writeFile(join(evidence, "summary.json"), `${JSON.stringify({ mode: live ? "live" : (mode.areas?.join(",") ?? "local"), results, commands, removedScratch }, null, 2)}\n`)
    }
  }
  return results.every(({ status }) => status === "pass")
}

if (import.meta.main) {
  try {
    const mode = parseArgs(process.argv.slice(2))
    if (mode.kind === "help") console.log(usage)
    else if (!(await (mode.kind === "doctor" ? doctor(mode.live) : verify(mode)))) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
