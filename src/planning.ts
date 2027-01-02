import { analyzeContext, type ContextManifest, type ReviewInput } from "./context"
import { canonicalJson } from "./canonical-json"
import { deriveSkip } from "./coverage"
import { loadModelConfiguration } from "./runtime/worker-process"
import type { GitHubReader } from "./github"
import type { ExecutionBudget } from "./budget"

export function planRouting(env: NodeJS.ProcessEnv) {
  const missing = ["REVIEW_MODEL_BASE_URL", "REVIEW_MODEL_ID"].filter((name) => !env[name]?.trim())
  // Validate every supplied field even when the rest of the route is absent.
  const filled = { ...env, REVIEW_MODEL_BASE_URL: env.REVIEW_MODEL_BASE_URL?.trim() || "https://unconfigured.invalid/",
    REVIEW_MODEL_ID: env.REVIEW_MODEL_ID?.trim() || "unconfigured", REVIEW_MODEL_API_KEY: "plan-validation" }
  const { routing } = loadModelConfiguration(filled)
  return missing.length ? { kind: "unconfigured" as const, missing } : { kind: "configured" as const, routing }
}

export function contextPlan(manifest: ContextManifest, models: ReturnType<typeof planRouting>) {
  const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
  const order = <T>(values: T[]) => values.sort((a, b) => compare(canonicalJson(a), canonicalJson(b)))
  const { limits } = manifest
  return {
    serviceContextDigest: manifest.serviceContextDigest, serviceContextSourceCount: manifest.serviceContext?.sources.length ?? 0,
    snapshot: manifest.snapshot, changedPaths: order(manifest.changes.map(({ oldPath, newPath, status, included, admission, patchDigest, patchStats }) => ({
      oldPath: oldPath ?? null, newPath: newPath ?? null, status, included, admission: order(admission.map((decision, index) => ({ ...decision, path: [...new Set([oldPath, newPath].filter((path) => path !== undefined))][index], forceRules: [...decision.forceRules].sort(compare), noiseRules: [...decision.noiseRules].sort(compare) }))), patchDigest, patchBytes: patchStats?.bytes ?? 0,
    }))),
    includedPaths: [...manifest.coverage.includedPaths].sort(compare), excludedPaths: order([...manifest.coverage.excludedPaths]),
    incompletePaths: order([...manifest.coverage.incompletePaths]), diagnostics: [...manifest.policyDiagnostics].sort(compare),
    patchBudget: { limitBytes: limits.maxPatchBytes, admittedBytes: manifest.changes.filter(({ included }) => included).reduce((sum, change) => sum + (change.patchStats?.bytes ?? 0), 0) },
    contextBudget: { limitBytes: limits.maxSnapshotBytes, maxChangedFiles: limits.maxChangedFiles, admittedBytes: manifest.files.filter(({ included }) => included).reduce((sum, file) => sum + file.bytes, 0) },
    models, skip: deriveSkip({ changedCount: manifest.changes.length, admittedCount: manifest.changes.filter(({ included }) => included).length, incompleteCount: manifest.coverage.incompletePaths.length }),
  }
}

export async function planLocal(input: Omit<ReviewInput, "out">, env: NodeJS.ProcessEnv) {
  const models = planRouting(env)
  return contextPlan((await analyzeContext(input)).manifest, models)
}

export async function planPullRequest(command: { repository: string; pr: number; config: string },
  deps: { github: GitHubReader; budget: ExecutionBudget }, env: NodeJS.ProcessEnv) {
  const models = planRouting(env)
  const captured = await deps.github.capturePullRequest({ repository: command.repository, pr: command.pr, budget: deps.budget })
  if (captured.eligibility.kind === "skip") return {
    serviceContextDigest: null, serviceContextSourceCount: 0,
    snapshot: null, changedPaths: [], includedPaths: [], excludedPaths: [], incompletePaths: [], diagnostics: [],
    patchBudget: { limitBytes: 0, admittedBytes: 0 },
    contextBudget: { limitBytes: 0, maxChangedFiles: 0, admittedBytes: 0 },
    models, skip: { reason: captured.eligibility.reason },
  }
  const fixed = await deps.github.prepareFixedRepository({ captured, configPath: command.config, budget: deps.budget })
  try {
    const { manifest } = await analyzeContext({ repo: fixed.directory, base: captured.baseSha, head: captured.headSha }, fixed.config,
      Date.now() + deps.budget.stageRemainingMs("prepare-init"))
    return contextPlan(manifest, models)
  } finally { await fixed.dispose() }
}
