import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import pkg from "../../package.json"
import { runActionCommand } from "./action-cli"
import { localChecks, type Drive } from "./cli"

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url))

async function invoke(args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { exitCode, stdout, stderr }
}

test("verification CLI help lists its supported user entry points", async () => {
  const result = await invoke(["--help"])
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toContain("bun run verify doctor [--live]")
  expect(result.stdout).toContain("--area cli|snapshot|runtime|github|java|history|eval|orchestration")
  expect(result.stdout).not.toContain("Evidence:")
})

test("help and doctor run without installed dependencies", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "verify-uninstalled-"))
  try {
    await mkdir(join(temporary, "src/verification"), { recursive: true })
    await writeFile(join(temporary, "package.json"), JSON.stringify(pkg))
    for (const file of ["cli.ts", "action-cli.ts"]) {
      await writeFile(join(temporary, "src/verification", file), await readFile(new URL(file, import.meta.url)))
    }
    for (const arg of ["--help", "doctor"]) {
      const child = Bun.spawn([process.execPath, "--no-env-file", "src/verification/cli.ts", arg], { cwd: temporary, stdout: "pipe", stderr: "pipe" })
      const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(stderr).toBe("")
      if (arg === "--help") {
        expect(exitCode).toBe(0)
        expect(stdout).toContain("Usage: bun run verify")
      } else {
        expect(exitCode).toBe(1)
        for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
          expect(stdout).toContain(`FAIL ${name}: not installed or unreadable`)
        }
      }
    }
    expect((await readdir(temporary)).sort()).toEqual(["package.json", "src"])
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test("verification CLI rejects invalid modes without creating evidence", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "verify-invalid-"))
  try {
    for (const args of [["--area", "unknown"], ["--area"], ["--area", "cli", "--area", "cli"], ["--live", "--area", "cli"], ["doctor", "--area", "cli"]]) {
      const result = await invoke(args, { TMPDIR: temporary })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain("Usage: bun run verify")
      expect(result.stdout).not.toContain("Evidence:")
      expect(await readdir(temporary)).toEqual([])
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test("read-only doctor exits successfully with the installed toolchain", async () => {
  const result = await invoke(["doctor"])
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toContain("PASS bun:")
  expect(result.stdout).toContain("PASS checkout:")
  expect(result.stdout).not.toContain("API_KEY")
})

test("the full test command discovers nested src and scripts tests without local tests", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "verify-discovery-"))
  try {
    for (const directory of ["src/nested", "scripts", "local/src", "local/scripts"]) await mkdir(join(temporary, directory), { recursive: true })
    await writeFile(join(temporary, "package.json"), JSON.stringify({ scripts: { test: pkg.scripts.test } }))
    for (const file of ["src/nested/example.test.ts", "scripts/example.test.ts"]) {
      await writeFile(join(temporary, file), 'import { test } from "bun:test"; test("in suite", () => {});\n')
    }
    for (const file of ["local/src/example.test.ts", "local/scripts/example.test.ts"]) {
      await writeFile(join(temporary, file), 'throw new Error("local tests must not be discovered");\n')
    }
    const child = Bun.spawn([process.execPath, "run", "test"], { cwd: temporary, stdout: "pipe", stderr: "pipe" })
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(exitCode).toBe(0)
    expect(stdout + stderr).toContain("2 pass")
    expect(stdout + stderr).toContain("2 files")
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test("combined focused areas run shared tests once and retain separate environment checks", async () => {
  const commands: { name: string; argv: string[]; overrides?: NodeJS.ProcessEnv }[] = []
  const drive: Drive = async (name, argv, overrides) => {
    commands.push({ name, argv, overrides })
    return { exitCode: 0, stdout: "", stderr: "" }
  }
  const checks = localChecks({ selectedAreas: ["runtime", "orchestration", "java", "github"], drive, scratch: "/unused/scratch", evidence: "/kept/evidence" })
  for (const check of checks) await check.run()
  expect(commands.map(({ name }) => name)).toEqual(["area-tests", "sdk", "java", "github-action-composite"])
  const files = commands[0].argv.slice(2)
  expect(new Set(files).size).toBe(files.length)
  for (const file of ["src/runtime/specialists.test.ts", "src/runtime/metering.test.ts", "src/orchestration.test.ts", "src/handoff.test.ts", "src/github.test.ts", "src/publish.test.ts", "src/action.test.ts", "scripts/workflows.test.ts", "src/fixtures/java-lifecycle.test.ts"]) {
    expect(files).toContain(file)
  }
  expect(commands[3].overrides?.REVIEW_VERIFICATION_EVIDENCE_DIRECTORY).toBe("/kept/evidence")
})

test("default verification retains all CLI journeys without repeating history tests", async () => {
  const commands: string[][] = []
  const drive: Drive = async (_name, argv) => {
    commands.push(argv)
    return { exitCode: 0, stdout: "", stderr: "" }
  }
  const checks = localChecks({ drive, scratch: "/unused/scratch", evidence: "/unused/evidence" })
  expect(checks.map(({ name }) => name)).toEqual(["typecheck", "tests", "sdk", "java", "cli", "snapshot", "history journey"])
  for (const check of checks.slice(0, 4)) await check.run()
  expect(commands).toEqual(["typecheck", "test", "smoke:sdk", "smoke:java"].map((script) => [process.execPath, "run", script]))
})

test("Action command failure leaves stdout and stderr evidence after scratch cleanup", async () => {
  const evidence = await mkdtemp(join(tmpdir(), "verify-action-evidence-"))
  const scratch = join(evidence, "scratch")
  await mkdir(scratch)
  try {
    await expect(runActionCommand({
      name: "failed-step", evidence, cwd: scratch,
      argv: [process.execPath, "--no-env-file", "-e", 'console.log("step output"); console.error("step failure"); process.exit(7)'],
    })).rejects.toThrow(`failed-step failed with exit 7; evidence: ${evidence}`)
    await rm(scratch, { recursive: true, force: true })
    expect(await readFile(join(evidence, "failed-step.stdout.txt"), "utf8")).toBe("step output\n")
    expect(await readFile(join(evidence, "failed-step.stderr.txt"), "utf8")).toBe("step failure\n")
  } finally {
    await rm(evidence, { recursive: true, force: true })
  }
})

test("Action command timeout kills an uncooperative child and retains its output after scratch cleanup", async () => {
  const evidence = await mkdtemp(join(tmpdir(), "verify-action-timeout-"))
  const scratch = join(evidence, "scratch")
  await mkdir(scratch)
  try {
    await expect(runActionCommand({
      name: "timed-out-step", evidence, cwd: scratch, timeout: 1_000,
      argv: [process.execPath, "--no-env-file", "-e", `
        process.on("SIGTERM", () => console.error("termination requested"))
        console.log(process.pid)
        console.log("step output")
        setInterval(() => {}, 100)
      `],
    })).rejects.toThrow(`timed-out-step timed out after 1000 ms; evidence: ${evidence}`)
    await rm(scratch, { recursive: true, force: true })
    const stdout = await readFile(join(evidence, "timed-out-step.stdout.txt"), "utf8")
    const pid = Number(stdout.split("\n")[0])
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
    expect(() => process.kill(pid, 0)).toThrow()
    expect(stdout).toContain("step output\n")
    expect(await readFile(join(evidence, "timed-out-step.stderr.txt"), "utf8")).toBe("termination requested\n")
  } finally {
    await rm(evidence, { recursive: true, force: true })
  }
}, 10_000)
