import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pkg from "../../package.json"

const root = join(import.meta.dir, "../..")
const installTimeoutMs = 120_000
const cleanupTimeoutMs = 5_000
export const verificationTestTimeoutMs = 300_000
export const actionCompositeTimeoutMs = installTimeoutMs + verificationTestTimeoutMs + 2 * cleanupTimeoutMs + 10_000

export async function runActionCommand({ name, argv, evidence, cwd = root, timeout = verificationTestTimeoutMs }: {
  name: string; argv: string[]; evidence: string; cwd?: string; timeout?: number
}): Promise<void> {
  const child = Bun.spawn(argv, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  let timedOut = false
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined
  const timer = setTimeout(() => {
    timedOut = true
    child.kill("SIGTERM")
    cleanupTimer = setTimeout(() => child.kill("SIGKILL"), cleanupTimeoutMs)
  }, timeout)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    await Bun.write(join(evidence, `${name}.stdout.txt`), stdout)
    await Bun.write(join(evidence, `${name}.stderr.txt`), stderr)
    if (timedOut) throw new Error(`${name} timed out after ${timeout} ms; evidence: ${evidence}`)
    if (exitCode !== 0) throw new Error(`${name} failed with exit ${exitCode}; evidence: ${evidence}`)
    console.log(`PASS ${name}`)
  } finally {
    clearTimeout(timer)
    clearTimeout(cleanupTimer)
  }
}

async function verifyAction(): Promise<void> {
  const { safeLoad } = await import("js-yaml")
  const { z } = await import("zod")
  const evidence = await mkdtemp(join(process.env.REVIEW_VERIFICATION_EVIDENCE_DIRECTORY ?? tmpdir(), "ai-code-review-action-"))
  console.log(`Action evidence: ${evidence}`)
  const manifest = z.object({ runs: z.object({ steps: z.array(z.object({ uses: z.string().optional() })) }) }).parse(safeLoad(await readFile(join(root, "action.yml"), "utf8")))
  if (manifest.runs?.steps?.[0]?.uses !== "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6") throw new Error("the setup-bun step differs from the root Action contract")
  if (Bun.version !== pkg.engines.bun) throw new Error(`Bun ${Bun.version} does not match Action version ${pkg.engines.bun}`)
  console.log("PASS pinned Bun setup equivalent")
  await runActionCommand({ name: "frozen-install", evidence, timeout: installTimeoutMs, argv: [process.execPath, "--no-env-file", "install", "--offline", "--frozen-lockfile", "--ignore-scripts"] })
  await runActionCommand({ name: "command-step", evidence, argv: [process.execPath, "--no-env-file", "test",
    "src/action.test.ts", "src/action-entry.test.ts", "src/cli.test.ts", "src/pr-review.test.ts",
    "src/churn-guard.test.ts", "scripts/workflows.test.ts", "src/state.test.ts", "src/feedback.test.ts", "src/handoff.test.ts", "src/publish.test.ts", "src/comment.test.ts", "src/github.test.ts",
    "src/runtime/request-policy.test.ts", "src/runtime/scripted-provider.test.ts"] })
}

if (import.meta.main) {
  try {
    await verifyAction()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
