import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runAction, type ActionCommand } from "./action-entry"
import { initializeState, commentStateSchema } from "./state"
import { renderCommentBody } from "./comment"
import { actionsExecutionSchema, identitySchema } from "./pr-contracts"

const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

async function fixture(mode = "review") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "action entry $; ' ")))
  temporary.push(root)
  const product = join(root, "product $; ' path")
  await symlink(join(import.meta.dir, ".."), product)
  const eventPath = join(root, "event.json")
  await writeFile(eventPath, JSON.stringify({ inputs: { pr: "17" } }))
  const env: NodeJS.ProcessEnv = {
    GITHUB_ACTION_PATH: product, REVIEW_PRODUCT_DIRECTORY: product, REVIEW_PRODUCT_COMMIT: "a".repeat(40),
    RUNNER_TEMP: root, GITHUB_RUN_ID: "1234", GITHUB_RUN_ATTEMPT: "2", GITHUB_REPOSITORY: "owner/repo",
    GITHUB_REPOSITORY_ID: "987654321", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: eventPath,
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_OUTPUT: join(root, "outputs"), REVIEW_ACTION_MODE: mode, REVIEW_ACTION_PR: "17",
    REVIEW_ACTION_CONFIG: "rules/config $; '.json", REVIEW_MODEL_API_KEY: "mask%\r\nkey",
    REVIEW_JOB_RESULT: "failure", REVIEW_DOWNLOAD_OUTCOME: "failure",
  }
  const logs: string[] = []
  const calls: ActionCommand[] = []
  return { root, env, logs, calls, execute: async (call: ActionCommand) => {
    expect(await readFile(env.GITHUB_OUTPUT!, "utf8")).toContain("status=failed\n")
    calls.push(call)
    return { exitCode: 1, stdout: "" }
  } }
}

test("review outputs precede execution and arguments preserve paths without shell expansion", async () => {
  const f = await fixture()
  expect(await runAction(f.env, { execute: f.execute, stdout: (s) => f.logs.push(s) })).toBe(1)
  expect(f.logs[0]).toBe("::add-mask::mask%25%0D%0Akey\n")
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]!.argv).toEqual([process.execPath, "--no-env-file", "run", join(f.env.GITHUB_ACTION_PATH!, "src/cli.ts"),
    "review", "--repository", "owner/repo", "--pr", "17", "--config", "rules/config $; '.json", "--out", join(f.root, "ai-code-review-1234-2")])
  expect(f.calls[0]!.cwd).toBe(f.env.GITHUB_ACTION_PATH!)
  expect(f.calls[0]!.env.REVIEW_MODEL_API_KEY).toBe(f.env.REVIEW_MODEL_API_KEY)
  const outputs = await readFile(f.env.GITHUB_OUTPUT!, "utf8")
  expect(outputs).toContain(`handoff-directory=${join(f.root, "ai-code-review-1234-2/handoff")}\n`)
  expect(outputs).toContain("handoff-artifact=ai-code-review-handoff-1234-2\nreplay-artifact=ai-code-review-replay-1234-2\n")
})

test("publish never reads model environment and invokes the publisher after a failed download", async () => {
  const f = await fixture("publish")
  for (const name of ["REVIEW_MODEL_API_KEY", "REVIEW_MODEL_ID", "REVIEW_MODEL_BASE_URL", "REVIEW_MODEL_PROVIDER_ID", "OPENAI_API_KEY", "INPUT_MODEL-API-KEY", "INPUT_MODEL_API_KEY"]) {
    Object.defineProperty(f.env, name, { enumerable: true, get() { throw new Error("model environment was read") } })
  }
  expect(await runAction(f.env, { execute: async (call) => {
    await f.execute(call)
    for (const name of Object.keys(call.env)) expect(name.startsWith("REVIEW_MODEL_") || name === "OPENAI_API_KEY" || name.startsWith("INPUT_MODEL_") || name === "INPUT_MODEL-API-KEY").toBe(false)
    return { exitCode: 1, stdout: JSON.stringify({ publication: { kind: "failed" }, commentId: "501" }) + "\n" }
  }, stdout: (s) => f.logs.push(s) })).toBe(1)
  expect(f.calls[0]!.argv.slice(4)).toEqual(["publish", "--repository", "owner/repo", "--pr", "17", "--package", join(f.root, "ai-code-review-download"), "--review-job-result", "failure"])
  expect(await readFile(f.env.GITHUB_OUTPUT!, "utf8")).toContain("run-directory=\nhandoff-directory=\nhandoff-artifact=\nreplay-artifact=\n")
  expect(await readFile(f.env.GITHUB_OUTPUT!, "utf8")).toContain("comment-id=501\n")
  expect(f.logs.join("")).not.toContain("add-mask")
})

test.each([
  ["REVIEW_ACTION_MODE", "unknown"], ["REVIEW_ACTION_PR", "017"], ["GITHUB_RUN_ATTEMPT", "02"],
  ["REVIEW_PRODUCT_COMMIT", "main"], ["REVIEW_PRODUCT_COMMIT", "v1"], ["REVIEW_PRODUCT_DIRECTORY", "/tmp"],
  ["REVIEW_DOWNLOAD_OUTCOME", "unknown"],
])("invalid %s prevents command execution", async (name, value) => {
  const f = await fixture("publish")
  f.env[name] = value
  expect(await runAction(f.env, { execute: f.execute, stderr: () => {} })).toBe(1)
  expect(f.calls).toHaveLength(0)
})

test("an entry preflight failure masks the key before its diagnostic", async () => {
  const f = await fixture()
  f.env.GITHUB_EVENT_NAME = "pull_request"
  f.env.GITHUB_STEP_SUMMARY = join(f.root, "summary.md")
  f.env.REVIEW_PRODUCT_COMMIT = "main"
  expect(await runAction(f.env, { execute: f.execute, stdout: (s) => f.logs.push(s), stderr: (s) => f.logs.push(s) })).toBe(1)
  expect(f.logs[0]).toStartWith("::add-mask::")
  expect(f.logs[1]).toContain("[input-invalid]")
  expect(f.logs[1]).not.toContain("main")
  expect(f.logs[2]).toContain("::error::[input-invalid]")
  expect(f.calls).toHaveLength(0)
  expect(await readFile(f.env.GITHUB_OUTPUT!, "utf8")).toContain("admission=\n")
  expect(await readFile(f.env.GITHUB_STEP_SUMMARY!, "utf8")).toContain("AI code review failed")
})

test("an entry validation diagnostic names the rejected environment field without echoing its value", async () => {
  const f = await fixture()
  f.env.REVIEW_ACTION_PR = "017-sensitive"
  expect(await runAction(f.env, { stderr: (s) => f.logs.push(s) })).toBe(1)
  expect(f.logs[0]).toContain('"path":["REVIEW_ACTION_PR"]')
  expect(f.logs[0]).toContain("must match pattern")
  expect(f.logs[0]).not.toContain("017-sensitive")
  expect(f.calls).toHaveLength(0)
})

test.each(["review", "publish"])("a %s execution failure reports its sanitized cause", async (mode) => {
  const f = await fixture(mode)
  f.env.GITHUB_TOKEN = "fake-github-token"
  if (mode === "publish") {
    for (const name of ["REVIEW_MODEL_API_KEY", "REVIEW_MODEL_ID", "REVIEW_MODEL_BASE_URL", "REVIEW_MODEL_PROVIDER_ID"]) {
      Object.defineProperty(f.env, name, { enumerable: true, get() { throw new Error("publish read model environment") } })
    }
  }
  expect(await runAction(f.env, {
    execute: async () => { throw new Error(`spawn failed with ${mode === "review" ? f.env.REVIEW_MODEL_API_KEY : f.env.GITHUB_TOKEN}`) },
    stdout: (s) => f.logs.push(s), stderr: (s) => f.logs.push(s),
  })).toBe(1)
  const diagnostic = f.logs.at(-1)!
  expect(diagnostic).toContain("[runtime-init]")
  expect(diagnostic).toContain("spawn failed with [redacted]")
  expect(diagnostic).not.toContain("mask%")
  expect(diagnostic).not.toContain("fake-github-token")
})

test.each([
  { reason: "not-pr-comment", issue: { number: 17 }, body: "/ai-review", type: "User", permission: "admin", permissionId: 7, requests: 0 },
  { reason: "bot-author", issue: { number: 17, pull_request: {} }, body: "/ai-review", type: "Bot", permission: "admin", permissionId: 7, requests: 0 },
  { reason: "command-mismatch", issue: { number: 17, pull_request: {} }, body: "/ai-review run\nextra", type: "User", permission: "admin", permissionId: 7, requests: 0 },
  { reason: "command-mismatch", issue: { number: 17, pull_request: {} }, body: "/ai-review\nrun", type: "User", permission: "admin", permissionId: 7, requests: 0 },
  { reason: "unauthorized-actor", issue: { number: 17, pull_request: {} }, body: "/ai-review", type: "User", permission: "read", permissionId: 7, requests: 1 },
  { reason: "unauthorized-actor", issue: { number: 17, pull_request: {} }, body: "/ai-review", type: "User", permission: "admin", permissionId: 8, requests: 1 },
])("comment admission ignores $reason before command execution", async (input) => {
  const f = await fixture()
  f.env.GITHUB_EVENT_NAME = "issue_comment"
  f.env.GITHUB_TOKEN = "test-token"
  f.env.GITHUB_STEP_SUMMARY = join(f.root, "summary.md")
  await writeFile(f.env.GITHUB_EVENT_PATH!, JSON.stringify({ action: "created", issue: input.issue,
    comment: { id: 600, body: input.body, user: { id: 7, login: "maintainer", type: input.type } } }))
  let requests = 0
  expect(await runAction(f.env, { execute: f.execute, stdout: () => {}, github: { fetch: async (url, init) => {
    requests++
    expect(String(url)).toEndWith("/collaborators/maintainer/permission")
    expect(init?.method).toBe("GET")
    return Response.json({ permission: input.permission, user: { id: input.permissionId } })
  } } })).toBe(0)
  expect(requests).toBe(input.requests)
  expect(f.calls).toHaveLength(0)
  expect(await readFile(f.env.GITHUB_OUTPUT!, "utf8")).toContain(`admission=ignore\nguard-reason=${input.reason}`)
  expect(await readFile(f.env.GITHUB_STEP_SUMMARY!, "utf8")).toContain(input.reason)
})

test.each(["/ai-review", " /ai-review run "])("authorized active command %s reaches review", async (body) => {
  const f = await fixture()
  f.env.GITHUB_EVENT_NAME = "issue_comment"
  f.env.GITHUB_TOKEN = "test-token"
  await writeFile(f.env.GITHUB_EVENT_PATH!, JSON.stringify({ action: "created", issue: { number: 17, pull_request: {} },
    comment: { id: 600, body, user: { id: 7, login: "maintainer", type: "User" } } }))
  await runAction(f.env, { execute: f.execute, stdout: () => {}, github: { fetch: async () => Response.json({ permission: "admin", user: { id: 7 } }) } })
  expect(f.calls).toHaveLength(1)
  expect(await readFile(f.env.GITHUB_OUTPUT!, "utf8")).toContain("admission=admit\nguard-reason=active-trigger")
})

test("a quota-exhausted push reads only comments, clears artifacts, and preserves the comment bytes", async () => {
  const f = await fixture()
  f.env.GITHUB_EVENT_NAME = "pull_request"
  f.env.GITHUB_RUN_ATTEMPT = "1"
  f.env.GITHUB_TOKEN = "test-token"
  f.env.GITHUB_STEP_SUMMARY = join(f.root, "summary.md")
  await writeFile(f.env.GITHUB_EVENT_PATH!, JSON.stringify({ action: "synchronize", pull_request: { number: 17 } }))
  const identity = identitySchema.parse({ repository: "owner/repo", repositoryId: "987654321", pr: 17 })
  const execution = actionsExecutionSchema.parse({ kind: "actions", reviewRunId: "gh-1000-1", workflowRunId: "1000", attempt: 1,
    trigger: { kind: "pull-request", action: "opened" }, triggeredAt: "2026-12-08T00:00:00Z", startedAt: "2026-12-08T00:00:00Z", runUrl: "https://github.com/owner/repo/actions/runs/1000/attempts/1" })
  const body = renderCommentBody(commentStateSchema.parse({ schemaVersion: 4, identity, ...initializeState({ identity, execution, receipt: { kind: "absent" } }),
    consecutiveUnconvergedAutoRuns: 3, lastReport: null, duplicateCommentIds: [], additionalDuplicateCount: 0,
    lastAttempt: { status: "failed", execution, snapshot: null, resultDigest: null, artifactDigest: null, freshness: { kind: "not-reviewed" }, failure: { code: "model-auth", stage: "initialization", message: "failed" } } }))
  const requests: string[] = []
  expect(await runAction(f.env, { execute: f.execute, stdout: () => {}, github: { fetch: async (url, init) => {
    expect(init?.method).toBe("GET")
    requests.push(String(url))
    return Response.json([{ id: 501, body, created_at: execution.startedAt, updated_at: execution.startedAt, user: { id: 41898282, login: "github-actions[bot]", type: "Bot" } }])
  } } })).toBe(0)
  expect(requests).toEqual(["https://api.github.com/repos/owner/repo/issues/17/comments?per_page=100&page=1"])
  expect(f.calls).toHaveLength(0)
  const outputs = await readFile(f.env.GITHUB_OUTPUT!, "utf8")
  expect(outputs).toContain("status=pause")
  expect(outputs).toContain("handoff-directory=\nhandoff-artifact=\nreplay-artifact=\n")
  expect(outputs).toContain("admission=pause\nguard-reason=quota-reached\nguard-used=3\nguard-limit=3")
  expect(await readFile(f.env.GITHUB_STEP_SUMMARY!, "utf8")).toContain("`/ai-review`")
})
