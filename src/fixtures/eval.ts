import { BUDGET_POLICY_VERSION } from "../budget-policy"
import { knownUsage } from "./usage"
import { resolveModelRouting } from "../model-routing"
import { randomUUID } from "node:crypto"
import { hashJson } from "../canonical-json"
import { candidateSchema } from "../contracts"
import {
  evalConfigSchema,
  frozenBatchSchema,
  observationSchema,
  judgementSchema,
  type Observation,
  type Judgement
} from "../eval-contracts"
const awaitConfig = await Bun.file(new URL("../../evals/configs/baseline.json", import.meta.url)).text()
export function vector() {
  const config = evalConfigSchema.parse({
    schemaVersion: 3,
    discovery: { kind: "monolithic" },
    experiment: "standard",
    repeats: 3,
    rules: { ...JSON.parse(awaitConfig).rules, requiredCapabilities: ["discovery"], resamples: 100 }
  })
  const root = {
    rootId: "root-1",
    locationState: "resolved",
    severity: "high",
    businessRule: "rule",
    trigger: "trigger",
    rootCause: "cause",
    consequence: "failure",
    paths: ["A.java"]
  }
  const batch = frozenBatchSchema.parse({
    schemaVersion: 6,
    evidenceClass: "human-adjudicated",
    adapterVersion: "internal-v2",
    matcherVersion: "human-dag-v2",
    batchId: randomUUID(),
    at: "2026-12-07T00:00:00Z",
    suite: "dev",
    viewsDirectory: "/nonexistent-evaluation-fixture",
    truthDigest: hashJson("truth"),
    config,
    configDigest: hashJson(config),
    prices: { schemaVersion: 2, entries: [] },
    cases: ["defect","normal"].map(caseId => ({ caseId, familyId:"family",leakageGroup:"family",caseKind:caseId === "normal" ? "clean" : "defect",roots:caseId === "normal" ? [] : [root],followUps:[],baseSha:"a".repeat(40),headSha:"b".repeat(40) })),
    schedule: Array.from({ length: 5 }, (_, i) => ({
      observationId: hashJson(i), caseId: i === 4 ? "normal" : "defect", repeat: i+1, arm:"standard", tasks:["discovery"]
    })),
    provenance: {
      gitRevision: "a".repeat(40),
      dirtyWorktree: false,
      programDigest: hashJson("program"),
      promptDigests: { discovery: hashJson("discover"), verification: hashJson("verify") },
      routing: resolveModelRouting({
        env: {
          REVIEW_MODEL_PROVIDER_ID: "local",
          REVIEW_MODEL_ID: "model",
          REVIEW_MODEL_BASE_URL: "http://localhost/v1"
        }
      }),
      registryDigest: hashJson("registry"),
      registeredConfigs: [hashJson(config)],
      registeredVariants: {
        code: [hashJson("program"), hashJson("new code")],
        "discovery-prompt": [hashJson("discover")],
        "verification-prompt": [hashJson("verify")],
        routing: [
          hashJson(
            resolveModelRouting({
              env: {
                REVIEW_MODEL_PROVIDER_ID: "local",
                REVIEW_MODEL_ID: "model",
                REVIEW_MODEL_BASE_URL: "http://localhost/v1"
              }
            })
          )
        ],
        "discovery-policy": [hashJson({ kind: "monolithic" })],
        "verification-policy": [hashJson("verified"), hashJson("discovery-only")]
      },
      exposureReceipt: null,
      budgetPolicy: BUDGET_POLICY_VERSION,
      acceptance: "not-applicable"
    }
  })
  const ref = { side: "head", path: "A.java", startLine: 1, endLine: 1, excerpt: "broken();" }
  const candidate = candidateSchema.parse({
    id: "C-1",
    changeLocation: ref,
    trigger: "trigger",
    consequence: "failure",
    rootCause: "cause",
    citations: [ref]
  })
  const observation = (index: number, patch: Partial<Observation> = {}) => {
    const body = {
      schemaVersion: 4,
      batchId: batch.batchId,
      observationId: batch.schedule[index]!.observationId,
      at: batch.at,
      physicalRunId: randomUUID(),
      status: "complete",
      failureCode: null,
      candidates: [candidate],
      verifications: [],
      displayedIds: [candidate.id],
      duplicateIds: [],
      cappedIds: [],
      candidateCap: [],
      candidateDigest: hashJson([candidate]),
      wallMs: 100,
      sessionWorkMs: 80,
      stages: [{ stage: "discover", ms: 80 }],
      usage: knownUsage(10, 5),
      physicalUsage: knownUsage(10, 5),
      evidence: {},
      traces: [],
      diagnostics: { repoFileCount: null, admittedSnapshotBytes: null, omittedPathsByReason: {}, inlinePatchShare: null, sessions: [],
        duplicateCallsBlocked: null, logicalCalls: null, wireAttempts: null, discoverySubmissionState: "failed", simulatedPublicationAdmitted: false },
      rechecks: [],
      ...patch
    }
    const { digest: _digest, ...withoutDigest } = body
    return observationSchema.parse({ ...withoutDigest, digest: hashJson(withoutDigest) })
  }
  const judge = (observation: Observation, patch: Partial<Judgement> = {}) =>
    judgementSchema.parse({
      judgementId: randomUUID(),
      batchId: batch.batchId,
      observationId: observation.observationId,
      observationDigest: observation.digest,
      candidateId: "C-1",
      predecessors: [],
      decision: "tp",
      rootId: "root-1",
      knownInFrozenTruth: true,
      actor: "maintainer",
      reason: "oracle and source",
      at: batch.at,
      ...patch
    })
  return { batch, observation, judge, candidate }
}
