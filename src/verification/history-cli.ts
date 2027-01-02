import { BUDGET_POLICY_VERSION } from "../budget-policy"
import assert from "node:assert/strict"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Drive } from "./cli"
import { hashJson } from "../canonical-json"

export async function verifyHistoryCli({ drive, scratch, evidence }: { drive: Drive; scratch: string; evidence: string }): Promise<void> {
  const repo = join(scratch, "history-repo"), out = join(scratch, "history-run"), store = join(evidence, "history-store")
  await mkdir(repo)
  for (const args of [["init", "--quiet", "--initial-branch=main"], ["-c", "user.name=History", "-c", "user.email=history@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "history fixture"]]) {
    const result = await drive(`history-git-${args[0]}`, ["git", "-C", repo, ...args])
    assert.equal(result.exitCode, 0)
  }
  const env = { REVIEW_HISTORY_DIRECTORY: store }
  const reviewed = await drive("history-local-review", [process.execPath, "run", "review", "--", "--repo", repo, "--base", "HEAD", "--head", "HEAD", "--out", out], env)
  assert.equal(reviewed.exitCode, 0)
  const summary = JSON.parse(reviewed.stdout)
  assert.equal(summary.result.status, "skipped")
  assert.equal(summary.history.kind, "committed")
  await rm(out, { recursive: true })
  const queried = await drive("history-after-delete", [process.execPath, "run", "history", "--", "--run", summary.history.runId], env)
  assert.equal(queried.exitCode, 0)
  const history = JSON.parse(queried.stdout)
  const finished = history.records.find((event: { kind: string }) => event.kind === "run-finished")
  assert.deepEqual(finished.evidence.result, summary.result)
  assert.equal(finished.evidence.resultDigest, hashJson(summary.result))
  assert.equal(finished.evidence.configuration.budgetPolicyVersion, BUDGET_POLICY_VERSION)
  assert.deepEqual(history.issues, [])
  const pruned = await drive("history-prune-preview", [process.execPath, "run", "history", "--", "prune", "--older-than", "0d", "--keep-min", "0"], env)
  assert.equal(pruned.exitCode, 0)
  assert.equal(JSON.parse(pruned.stdout).applied, false)
  assert.equal(JSON.parse(pruned.stdout).plan.length, 1)
  await writeFile(join(evidence, "history-survival.json"), JSON.stringify({ runId: summary.history.runId, resultDigest: history.digest, removedScratchOutput: true }))
}
