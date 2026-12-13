import { z } from "zod"
import { canonicalJson, hashJson } from "./canonical-json"
import { tokenCategories } from "./usage"
import { sealEvaluation } from "./eval-metrics"
import {
  frozenBatchSchema,
  frozenSlot,
  recheckReceiptSchema,
  observationSchema,
  judgementSchema,
  normalizedCaseSchema,
  type FrozenBatch,
  type Observation,
  type Judgement,
  type NormalizedEvaluationCase,
  type Arm,
  type Attempt
} from "./eval-contracts"
const subject = (value: Pick<Judgement, "observationId" | "candidateId">) =>
  `${value.observationId}:${value.candidateId}`
export function resolveJudgements(judgements: readonly Judgement[]) {
  const ids = new Map<string, Judgement>()
  for (const judgement of judgements) {
    const previous = ids.get(judgement.judgementId)
    if (previous && hashJson(previous) !== hashJson(judgement)) throw new Error("conflicting judgement ID")
    ids.set(judgement.judgementId, judgement)
  }
  const visit = (value: Judgement, visiting: Set<string>) => {
    if (visiting.has(value.judgementId)) throw new Error("cyclic judgement predecessors")
    for (const id of value.predecessors) {
      const parent = ids.get(id)
      if (
        !parent ||
        subject(parent) !== subject(value) ||
        parent.batchId !== value.batchId ||
        parent.observationDigest !== value.observationDigest
      )
        throw new Error("invalid judgement predecessor")
      visit(parent, new Set([...visiting, value.judgementId]))
    }
  }
  for (const judgement of ids.values()) visit(judgement, new Set())
  const superseded = new Set([...ids.values()].flatMap(({ predecessors }) => predecessors))
  const tips = new Map<string, Judgement[]>()
  for (const judgement of ids.values())
    if (!superseded.has(judgement.judgementId))
      tips.set(subject(judgement), [...(tips.get(subject(judgement)) ?? []), judgement])
  return tips
}

function validateVersionEvidence(evidence: unknown, batch: FrozenBatch) {
  if (!evidence || typeof evidence !== "object" || !("versions.json" in evidence)) return
  const versions = z.object({ "versions.json": z.object({ program: z.string(), discoverPrompt: z.string(), verifyPrompt: z.string() }) }).parse(evidence)["versions.json"]
  if (versions.program !== batch.provenance.programDigest || versions.discoverPrompt !== batch.provenance.promptDigests.discovery || versions.verifyPrompt !== batch.provenance.promptDigests.verification)
    throw new Error("observation program or prompt provenance drift")
}
export function sealInternalEvaluation(
  input: { batch: FrozenBatch; observations: readonly Observation[]; judgements: readonly Judgement[] },
  arm: Arm | null = null
) {
  const batch = frozenBatchSchema.parse(input.batch),
    observations = input.observations.map((o) => observationSchema.parse(o)),
    judgments = input.judgements.map((j) => judgementSchema.parse(j))
  const byId = new Map<string, Observation>()
  for (const o of observations) {
    if (o.batchId !== batch.batchId || !batch.schedule.some((s) => s.observationId === o.observationId))
      throw new Error("observation outside frozen schedule")
    validateVersionEvidence(o.evidence,batch)
    const prior = byId.get(o.observationId)
    if (prior && prior.digest !== o.digest) throw new Error("conflicting observation")
    byId.set(o.observationId, o)
  }
  for (const j of judgments) {
    const o = byId.get(j.observationId),
      slot = batch.schedule.find((s) => s.observationId === j.observationId)
    if (
      j.batchId !== batch.batchId ||
      !o ||
      o.digest !== j.observationDigest ||
      ![...o.candidates, ...o.candidateCap].some((c) => c.id === j.candidateId)
    )
      throw new Error("judgement references an unknown observation or candidate")
    if (j.decision === "tp" && j.knownInFrozenTruth !== frozenSlot(batch, slot!).roots.some((r) => r.rootId === j.rootId))
      throw new Error("judgement frozen-root classification mismatch")
  }
  const tips = resolveJudgements(judgments),
    cases = new Map<string, NormalizedEvaluationCase>()
  for (const scheduled of batch.schedule) {
    const slot = frozenSlot(batch, scheduled)
    const o = byId.get(slot.observationId),
      previous = cases.get(slot.caseId)
    const material = z
      .object({
        "coverage.json": z.object({
          incompletePaths: z.array(z.object({ path: z.string() })),
          excludedPaths: z.array(z.object({ path: z.string() }))
        })
      })
      .safeParse(o?.evidence)
    const sessions = z
      .object({
        sessions: z.array(z.object({ name: z.string(), modelId: z.string(), usage: observationSchema.shape.usage }))
      })
      .safeParse(o?.evidence)
    const rechecks = (slot.tasks.includes("recheck") ? slot.followUps : []).map((task) => {
      const result = o?.rechecks.find((r) => r.taskId === task.taskId)
      return {
        taskId: task.taskId,
        actual: task.actual,
        predicted: result?.predicted ?? ("unknown-not-run" as const),
        provenance: hashJson({ task, result: result ?? null })
      }
    })
    if (
      o &&
      (new Set(o.rechecks.map((r) => r.taskId)).size !== o.rechecks.length ||
        o.rechecks.some((r) => !slot.followUps.some((t) => t.taskId === r.taskId)))
    )
      throw new Error("recheck outside frozen schedule")
    const recheckReceipts = o?.evidence && typeof o.evidence === "object" && "recheckRuns" in o.evidence
      ? z.object({recheckRuns:z.array(recheckReceiptSchema)}).parse(o.evidence).recheckRuns : []
    for (const receipt of recheckReceipts) validateVersionEvidence(receipt.evidence,batch)
    if (new Set(recheckReceipts.map(r=>r.taskId)).size !== recheckReceipts.length || recheckReceipts.some(r=>!slot.tasks.includes("recheck") || !slot.followUps.some(t=>t.taskId===r.taskId))) throw new Error("recheck receipt outside frozen schedule")
    const attempt = {
      observationId: slot.observationId,
      arm: slot.arm,
      repeat: slot.repeat,
      supportedTasks: slot.tasks,
      execution: o?.status ?? "missing",
      recheckReceipts,
      materialLoss: material.success
        ? slot.roots.flatMap<Attempt["materialLoss"][number]>((r) => {
            if (r.paths.some((p) => material.data["coverage.json"].incompletePaths.some((m) => m.path === p)))
              return [{ rootId: r.rootId, reason: "material-incomplete" as const }]
            if (r.paths.some((p) => material.data["coverage.json"].excludedPaths.some((m) => m.path === p)))
              return [{ rootId: r.rootId, reason: "intentional-exclusion" as const }]
            return []
          })
        : [],
      occurrences: o
        ? [...o.candidates, ...o.candidateCap].map((c) => {
            const revisions = tips.get(`${o.observationId}:${c.id}`) ?? [],
              j = revisions.length === 1 ? revisions[0] : undefined
            const disposition = !j
              ? {
                  kind: "pending" as const,
                  reason: revisions.length ? "conflicting-adjudication" : "pending-adjudication"
                }
              : j.decision === "tp"
                ? { kind: j.knownInFrozenTruth ? ("known" as const) : ("novel" as const), rootId: j.rootId! }
                : { kind: j.decision === "fp" ? ("false-positive" as const) : ("undecidable" as const) }
            const verification = o.verifications.find((v) => v.candidateId === c.id)
            const stage = o.displayedIds.includes(c.id)
              ? ("displayed" as const)
              : o.cappedIds.includes(c.id)
                ? ("publication-cap" as const)
                : o.duplicateIds.includes(c.id)
                  ? ("display-dedup" as const)
                  : o.candidateCap.some((v) => v.id === c.id)
                    ? ("candidate-cap" as const)
                    : verification?.decision === "reject"
                      ? ("verification-reject" as const)
                      : ("verification-unknown" as const)
            const { id: _id, ...content } = c
            return {
              id: c.id,
              contentDigest: hashJson(content),
              displayed: o.displayedIds.includes(c.id),
              stage,
              disposition,
              tolerantDisposition: null
            }
          })
        : [],
      rechecks,
      receipt: o
        ? {
            physicalRunId: o.physicalRunId,
            route: batch.provenance.routing,
            physicalUsage: o.physicalUsage,
            logicalUsage: o.usage,
            sessions: sessions.success
              ? sessions.data.sessions.map(({ name, modelId, usage }) => ({ name, modelId, usage }))
              : [],
            timingProvenance: slot.arm === "paired-a" ? "projected" : "measured",
            wallMs: Math.round(o.wallMs),
            sessionWorkMs: Math.round(o.sessionWorkMs)
          }
        : null
    }
    const record = normalizedCaseSchema.parse({
      source: "internal-java",
      caseId: slot.caseId,
      familyId: slot.familyId,
      leakageGroup: slot.leakageGroup,
      snapshot: { baseSha: slot.baseSha, headSha: slot.headSha },
      caseKind: slot.caseKind,
      evidenceClass: batch.evidenceClass,
      supportedTasks: [...new Set([...(previous?.supportedTasks ?? []), ...slot.tasks])].sort(),
      roots: slot.roots,
      attempts: [...(previous?.attempts ?? []), attempt]
    })
    if (
      previous &&
      canonicalJson({ ...previous, attempts: [], supportedTasks: [] }) !==
        canonicalJson({ ...record, attempts: [], supportedTasks: [] })
    )
      throw new Error("inconsistent frozen case")
    cases.set(slot.caseId, record)
  }
  return sealEvaluation({
    batch,
    cases: [...cases.values()],
    judgmentsDigest: hashJson([...judgments].sort((a, b) => a.judgementId.localeCompare(b.judgementId))),
    arm
  })
}

export function acceptanceExposure(
  records: readonly { kind: string; truthDigest?: string }[],
  truthDigest: string,
  legacyObservedDigests: readonly string[]
) {
  return records.some((r) => r.kind === "acceptance-observed" && r.truthDigest === truthDigest) ||
    legacyObservedDigests.includes(truthDigest)
    ? ("previously-observed" as const)
    : ("first-observation" as const)
}

export function observationRechecks(
  slot: Pick<FrozenBatch["cases"][number], "followUps">,
  results: readonly { findingId: string; code: { kind: string; notRun?: boolean } }[]
) {
  return slot.followUps.map((task) => {
    const result = results.find((r) => r.findingId === task.prior.id)
    const predicted =
      result?.code.kind === "persists"
        ? ("persists" as const)
        : result?.code.kind === "addressed"
          ? ("addressed" as const)
          : result?.code.kind === "unknown" && !result.code.notRun
            ? ("unknown-model" as const)
            : ("unknown-not-run" as const)
    return {
      taskId: task.taskId,
      predicted,
      evidenceDigest: hashJson(result ?? { taskId: task.taskId, reason: "not-run" })
    }
  })
}
