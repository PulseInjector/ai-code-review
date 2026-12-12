import { claimAcceptance, reserveAcceptance } from "./eval-acceptance"
import { type DiscoveryPolicy } from "./orchestration"
import { lookupModelPrice } from "./model-routing"
import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { z } from "zod"
import { canonicalJson, hashJson, hashText } from "./canonical-json"
import { createJavaEvalRepository, readCaseCatalog, readFamilyTruth } from "./fixtures/java-eval"
import { openJournal, readHistory, resolveStoreLocation, type StoreLocation } from "./local-store"
import { runReview } from "./review"
import { loadModelConfiguration } from "./runtime/worker-process"
import { historyUsageSchema } from "./history-wire"
import { hashProductSources, hashPromptTemplates, hashEvaluationRegistry } from "./product-identity"
import { redactFloor } from "./redact"
import { selectDisplayCandidates } from "./contracts"
import { executeReview } from "./review-engine"
import { compareMetrics, computeMetrics, mdePreflight, renderMetricSummary } from "./eval-metrics"
import {
  evalConfigSchema,
  evaluationMetricsExportSchema,
  frozenSlot,
  validateBatchFrameSize,
  frozenBatchSchema,
  judgementSchema,
  observationBodySchema,
  observationSchema,
  pricesSchema,
  evaluationRegistrySchema,
  armSchema,
  factors,
  type FrozenBatch,
  type Judgement,
  type Observation,
  type Arm
} from "./eval-contracts"
import { acceptanceExposure, observationRechecks, resolveJudgements, sealInternalEvaluation } from "./eval-internal"
import { readFollowUpTasks } from "./eval-follow-up"
const metricsFor = (
  batch: FrozenBatch,
  observations: readonly Observation[],
  judgements: readonly Judgement[],
  arm: Arm | null = null
) => computeMetrics(sealInternalEvaluation({ batch, observations, judgements }, arm))
const compareControlB = (batch: FrozenBatch, observations: readonly Observation[], judgements: readonly Judgement[]) =>
  batch.config.experiment !== "control-b"
    ? []
    : (["forced-specialists", "tiered-specialists"] as const).map((arm) => ({
        arm,
        ...compareMetrics(
          sealInternalEvaluation({ batch, observations, judgements }, "monolithic"),
          sealInternalEvaluation({ batch, observations, judgements }, arm)
        )
      }))

const root = join(import.meta.dir, "..")
async function readRegistry() {
  const registry = evaluationRegistrySchema.parse(JSON.parse(await readFile(join(root, "evals/registry.json"), "utf8")))
  if (registry.evaluatorDigest !== (await hashEvaluationRegistry()))
    throw new Error("evaluation registry is stale; preregister and commit the current evaluator before running")
  return registry
}
const json = (value: unknown) => z.json().parse(value)
const clean = (value: unknown, secrets: string[]) =>
  JSON.parse(JSON.stringify(value, (_key, child) => (typeof child === "string" ? redactFloor(child, secrets) : child)))
async function locationFor(env = process.env) {
  return resolveStoreLocation({ env, forbiddenCheckouts: [root] })
}
type EvaluationInput = {
  suite: "dev" | "acceptance"
  configPath: string
  out: string
  reservationId?: string
  selection?: { kind: "family" | "case"; id: string }
}
async function availableOutput(out: string) {
  const path = resolve(out)
  await resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: path }, forbiddenCheckouts: [root] })
  const existing = await lstat(path).then(
    () => true,
    (error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false
      throw error
    }
  )
  if (existing) throw new Error("evaluation output directory must be new")
  if (!(await lstat(dirname(path))).isDirectory())
    throw new Error("evaluation output parent must be an existing directory")
  return path
}
function selectFamilies(catalog: Awaited<ReturnType<typeof readCaseCatalog>>, input: EvaluationInput) {
  const selection = input.selection
  const families = catalog.families.filter(
    (family) =>
      family.suite === input.suite &&
      (selection === undefined ||
        (selection.kind === "family"
          ? family.familyId === selection.id
          : family.cases.some(({ caseId }) => caseId === selection.id)))
  )
  if (!families.length) throw new Error("evaluation selection matched no cases")
  return families
}
const experimentArms = (experiment: z.infer<typeof evalConfigSchema>["experiment"]): Arm[] =>
  experiment === "control-b"
    ? ["monolithic", "forced-specialists", "tiered-specialists"]
    : experiment === "standard"
      ? ["standard"]
      : experiment === "control-a-paired"
        ? ["paired-a", "paired-b"]
        : ["full-a", "full-b"]

export async function preflightEvaluation(input: EvaluationInput, env: NodeJS.ProcessEnv = process.env) {
  const location = await locationFor(env)
  const out = await availableOutput(input.out)
  const config = evalConfigSchema.parse(JSON.parse(await readFile(input.configPath, "utf8")))
  const catalog = await readCaseCatalog(),
    families = selectFamilies(catalog, input)
  let connection: ReturnType<typeof loadModelConfiguration>
  try {
    connection = loadModelConfiguration(env)
  } catch {
    throw new Error("model environment configuration is invalid; check the four REVIEW_MODEL_* settings")
  }
  const prices = pricesSchema.parse(JSON.parse(await readFile(join(root, "evals/prices.json"), "utf8")))
  const registry = await readRegistry(),
    prompts = await hashPromptTemplates(),
    programDigest = await hashProductSources()
  const variants = {
    code: programDigest,
    "discovery-prompt": prompts.discoverPrompt,
    "verification-prompt": prompts.verifyPrompt,
    routing: hashJson(connection.routing),
    "discovery-policy": hashJson(config.discovery),
    "verification-policy": hashJson("verified")
  }
  const armVariants = config.experiment === "control-b" ? [variants, {...variants,"discovery-policy":hashJson({kind:"forced-specialists"})}, {...variants,"discovery-policy":hashJson({kind:"tiered-specialists",classifierVersion:"scope-v1"})}] : config.experiment.startsWith("control-a") ? [variants,{...variants,"verification-policy":hashJson("discovery-only")}] : [variants]
  const unregistered: string[] = [...new Set(armVariants.flatMap(v => factors.filter(f => !registry.variants[f].includes(v[f]))))]
  if (!registry.configs.includes(hashJson(config))) unregistered.push("config")
  const today = new Date().toISOString().slice(0, 10)
  const routes = [connection.routing.discovery, connection.routing.verification]
  const covered = routes.map((route) =>
    lookupModelPrice(prices, { providerId: route.providerId, modelId: route.id, endpoint: route.endpoint }, today)
  )
  const arms = experimentArms(config.experiment),
    batchId = randomUUID()
  const priorTasks = new Map<string, Awaited<ReturnType<typeof readFollowUpTasks>>>()
  for (const family of families)
    for (const entry of family.cases)
      if (!config.experiment.startsWith("control-a") && (input.selection?.kind !== "case" || entry.caseId === input.selection.id))
        priorTasks.set(
          entry.caseId,
          await readFollowUpTasks({
            familyId: family.familyId,
            caseId: entry.caseId,
            headSha: entry.headSha,
            baseSha: family.commits.base,
            defectSha: family.commits.defect,
            persistSha: family.commits.persist
          })
        )
  const projectedCases = families.flatMap((family) =>
    family.cases
      .filter((entry) => input.selection?.kind !== "case" || entry.caseId === input.selection.id)
      .map((entry) => ({
        caseId: entry.caseId,
        familyId: family.familyId,
        leakageGroup: family.leakageGroup,
        caseKind: "unlabeled" as const,
        baseSha: entry.baseSha,
        headSha: entry.headSha,
        roots: [],
        followUps: priorTasks.get(entry.caseId) ?? []
      }))
  )
  const projectedSchedule = projectedCases.flatMap((entry) =>
    Array.from({ length: config.repeats }, (_, index) =>
      arms.map((arm) => ({
        observationId: hashJson({ batchId, caseId: entry.caseId, repeat: index + 1, arm }),
        caseId: entry.caseId,
        repeat: index + 1,
        arm,
        tasks: ["discovery" as const, ...(entry.followUps.length > 0 ? (["recheck"] as const) : [])]
      }))
    ).flat()
  )
  const projectedBatchFrameBytes = validateBatchFrameSize(
    frozenBatchSchema.parse({
      schemaVersion: 4,
      evidenceClass: "human-adjudicated",
      adapterVersion: "internal-v2",
      matcherVersion: "human-dag-v2",
      batchId,
      at: new Date().toISOString(),
      suite: input.suite,
      viewsDirectory: out,
      truthDigest: catalog.truthDigests[input.suite],
      config,
      configDigest: hashJson(config),
      prices,
      cases: projectedCases,
      schedule: projectedSchedule,
      provenance: {
        gitRevision: "0".repeat(40),
        dirtyWorktree: false,
        programDigest,
        promptDigests: { discovery: prompts.discoverPrompt, verification: prompts.verifyPrompt },
        routing: connection.routing,
        registryDigest: hashJson(registry),
        registeredVariants: registry.variants,
        registeredConfigs: registry.configs,
        exposureReceipt: input.suite === "acceptance" ? "0".repeat(64) : null,
        budgetPolicy: "segment-3-budget-v1",
        acceptance: input.suite === "acceptance" ? "first-observation" : "not-applicable"
      }
    })
  )
  const independentFamilies = new Set(families.map((f) => f.leakageGroup)).size
  return {
    status: "ready",
    suite: input.suite,
    out,
    store: location.root,
    configDigest: hashJson(config),
    caseIds: families.flatMap(({ cases }) =>
      cases
        .filter(({ caseId }) => input.selection?.kind !== "case" || input.selection.id === caseId)
        .map(({ caseId }) => caseId)
    ),
    modelConfigured: true,
    registryDigest: hashJson(registry),
    attribution: { registered: unregistered.length === 0, unregistered },
    projectedBatchFrameBytes,
    statisticalScope: {
      maximumTier:
        independentFamilies < 20 || input.suite !== "acceptance"
          ? "provisional"
          : "requires-first-observation-and-inference",
      independentFamilies,
      mde: mdePreflight(config.rules, independentFamilies)
    },
    priceCoverage: covered.every((price) => price !== null)
      ? { kind: "covered", effectiveDate: covered[0]!.effectiveDate }
      : { kind: "unavailable", reason: "missing-price", accounting: "tokens-only" }
  }
}
export async function pendingEvaluation(input: { batchId: string; location?: StoreLocation; blind?: boolean }) {
  const data = await readEvaluation(input.batchId, input.location)
  const tips = resolveJudgements(data.judgements)
  const claims = data.batch.schedule.flatMap((slot) => {
    const observation = data.observations.find(({ observationId }) => observationId === slot.observationId)
    if (!observation) return []
    return [...observation.candidates, ...observation.candidateCap].flatMap((candidate) => {
      const currentTips = tips.get(`${observation.observationId}:${candidate.id}`) ?? []
      if (currentTips.length === 1) return []
      return [
        {
          batchId: input.batchId,
          observationId: observation.observationId,
          observationDigest: observation.digest,
          candidateId: candidate.id,
          caseId: slot.caseId,
          repeat: slot.repeat,
          ...(input.blind ? {} : { arm: slot.arm }),
          displayed: observation.displayedIds.includes(candidate.id),
          status: currentTips.length === 0 ? "unadjudicated" : "conflicting",
          currentTips: currentTips.map(({ judgementId }) => judgementId).sort(),
          candidate
        }
      ]
    })
  })
  return { batchId: input.batchId, pendingAdjudications: claims.length, claims }
}
function git(...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error("cannot read evaluation product provenance")
  return new TextDecoder().decode(result.stdout).trim()
}
async function exportViews(out: string, files: Record<string, unknown>, fresh: boolean) {
  if (fresh) {
    await availableOutput(out)
    await mkdir(resolve(out), { mode: 0o700 })
  }
  for (const [name, value] of Object.entries(files)) {
    const temporary = join(resolve(out), `.${name}.${randomUUID()}.tmp`)
    await writeFile(temporary, typeof value === "string" ? value : `${canonicalJson(value)}\n`, {
      flag: "wx",
      mode: 0o600
    })
    await rename(temporary, join(resolve(out), name))
  }
}
export async function readEvaluation(batchId: string, providedLocation?: StoreLocation) {
  const location = providedLocation ?? (await locationFor())
  const history = await readHistory({ location, query: { kind: "batch", batchId: z.uuidv4().parse(batchId) } })
  if (history.issues.some(({ code }) => code !== "incomplete-tail")) throw new Error("evaluation history is corrupt")
  const starts = history.records.filter((event) => event.kind === "batch-started")
  if (starts.length !== 1) throw new Error("missing or conflicting frozen batch")
  const batch = frozenBatchSchema.parse(starts[0]!.batch)
  if (batch.batchId !== batchId) throw new Error("batch identity mismatch")
  const observations = new Map<string, Observation>(),
    judgements = new Map<string, Judgement>()
  for (const event of history.records) {
    if (event.kind === "observation-finished") {
      const observation = observationSchema.parse(event.observation)
      if (
        observation.batchId !== batchId ||
        !batch.schedule.some(({ observationId }) => observationId === observation.observationId)
      )
        throw new Error("observation outside frozen schedule")
      if (
        observations.has(observation.observationId) &&
        observations.get(observation.observationId)!.digest !== observation.digest
      )
        throw new Error("conflicting observation")
      observations.set(observation.observationId, observation)
    }
    if (event.kind === "judgement") {
      const judgement = judgementSchema.parse(event.judgement)
      if (
        judgements.has(judgement.judgementId) &&
        hashJson(judgements.get(judgement.judgementId)) !== hashJson(judgement)
      )
        throw new Error("conflicting judgement")
      judgements.set(judgement.judgementId, judgement)
    }
  }
  const result = { batch, observations: [...observations.values()], judgements: [...judgements.values()] }
  validateJudgements(result)
  return result
}

export async function executeEvalCommand(args: readonly string[], env: NodeJS.ProcessEnv) {
  const sub = args[0]?.startsWith("--") ? "run" : args[0]
  const flags = sub === "run" ? args : args.slice(1)
  const allowed =
    sub === "run" || sub === "preflight"
      ? ["--suite", "--config", "--out", "--family", "--case", "--reservation"]
      : sub === "reserve" ? ["--suite","--config","--slots"]
      : sub === "pending"
        ? ["--batch", "--blind"]
        : sub === "adjudicate"
          ? ["--batch", "--input"]
          : sub === "report"
            ? ["--batch", "--out"]
            : sub === "compare"
              ? ["--baseline", "--candidate", "--out", "--baseline-arm", "--candidate-arm"]
              : []
  if (!allowed.length)
    throw new Error(
      "usage: eval --suite dev|acceptance --config <path> --out <new-directory>; eval preflight|pending|adjudicate|report|compare"
    )
  const values = new Map<string, string>()
  for (let index = 0; index < flags.length; index += 2) {
    if (flags[index] === "--blind" && sub === "pending" && !values.has("--blind")) { values.set("--blind","true"); index--; continue }
    const key = flags[index],
      value = flags[index + 1]
    if (!key || !allowed.includes(key) || !value || value.startsWith("--") || values.has(key))
      throw new Error("invalid eval options")
    values.set(key, value)
  }
  const required = (key: string) => {
    const value = values.get(key)
    if (!value) throw new Error(`missing ${key}`)
    return value
  }
  const location = await locationFor(env)
  if (sub === "reserve") {
    if (required("--suite") !== "acceptance") throw new Error("reserve requires acceptance suite")
    return {...await reserveEvaluation({configPath:required("--config"),slots:values.has("--slots") ? Number(required("--slots")) : 2},env),exitCode:0}
  }
  if (sub === "pending")
    return { ...(await pendingEvaluation({ batchId: required("--batch"), location, blind:values.has("--blind") })), exitCode: 0 }
  if (sub === "adjudicate")
    return {
      ...(await adjudicateEvaluation({
        batchId: required("--batch"),
        decisions: JSON.parse(await readFile(required("--input"), "utf8")),
        location
      })),
      exitCode: 0
    }
  if (sub === "report")
    return {
      ...(await reportEvaluation({ batchId: required("--batch"), out: required("--out"), location })),
      exitCode: 0
    }
  if (sub === "compare")
    return {
      ...(await compareEvaluations({
        baseline: required("--baseline"),
        candidate: required("--candidate"),
        baselineArm: values.has("--baseline-arm") ? armSchema.parse(required("--baseline-arm")) : undefined,
        candidateArm: values.has("--candidate-arm") ? armSchema.parse(required("--candidate-arm")) : undefined,
        out: required("--out"),
        location
      })),
      exitCode: 0
    }
  if (values.has("--family") && values.has("--case")) throw new Error("select a family or a case")
  const input: EvaluationInput = {
    suite: z.enum(["dev", "acceptance"]).parse(required("--suite")),
    configPath: required("--config"),
    out: required("--out"),
    ...(values.has("--reservation") ? {reservationId:required("--reservation")} : {}),
    ...(values.has("--family")
      ? { selection: { kind: "family", id: required("--family") } }
      : values.has("--case")
        ? { selection: { kind: "case", id: required("--case") } }
        : {})
  }
  if (sub === "preflight") return { ...(await preflightEvaluation(input, env)), exitCode: 0 }
  return runEvaluation(input, { env, progress: (event) => console.error(JSON.stringify(event)) })
}
function validateJudgements(input: { batch: FrozenBatch; observations: Observation[]; judgements: Judgement[] }) {
  for (const judgement of input.judgements) {
    const observation = input.observations.find(({ observationId }) => observationId === judgement.observationId)
    const slot = input.batch.schedule.find(({ observationId }) => observationId === judgement.observationId)
    if (
      judgement.batchId !== input.batch.batchId ||
      !observation ||
      observation.digest !== judgement.observationDigest ||
      ![...observation.candidates, ...observation.candidateCap].some(({ id }) => id === judgement.candidateId)
    )
      throw new Error("judgement references an unknown observation or candidate")
    if (
      judgement.decision === "tp" &&
      judgement.knownInFrozenTruth !== frozenSlot(input.batch, slot!).roots.some(({ rootId }) => rootId === judgement.rootId)
    )
      throw new Error("judgement frozen-root classification mismatch")
  }
  metricsFor(input.batch, input.observations, input.judgements)
}
function evaluationViews(data: Awaited<ReturnType<typeof readEvaluation>>) {
  const metrics = metricsFor(data.batch, data.observations, data.judgements)
  const byArm = Object.fromEntries(
    [...new Set(data.batch.schedule.map(({ arm }) => arm))].map((arm) => [
      arm,
      metricsFor(data.batch, data.observations, data.judgements, arm)
    ])
  )
  return {
    metrics,
    files: {
      "batch.json": data.batch,
      "cases.jsonl": data.observations.map(canonicalJson).join("\n") + (data.observations.length ? "\n" : ""),
      "judgements.jsonl": data.judgements.map(canonicalJson).join("\n") + (data.judgements.length ? "\n" : ""),
      "metrics.json": evaluationMetricsExportSchema.parse({ ...metrics, byArm, controlB: compareControlB(data.batch, data.observations, data.judgements) }),
      "summary.md":
        renderMetricSummary(metrics) +
        Object.entries(byArm)
          .map(([arm, report]) => `\n## ${arm}\n\n${renderMetricSummary(report).replace("# Evaluation report\n", "")}`)
          .join("")
    }
  }
}
export async function reportEvaluation(input: { batchId: string; out: string; location?: StoreLocation }) {
  const { metrics, files } = evaluationViews(await readEvaluation(input.batchId, input.location))
  await exportViews(input.out, files, true)
  return {
    batchId: input.batchId,
    inputsDigest: metrics.inputsDigest,
    metricsPath: join(resolve(input.out), "metrics.json"),
    summaryPath: join(resolve(input.out), "summary.md"),
    pendingAdjudications: metrics.pendingAdjudications
  }
}
export async function adjudicateEvaluation(
  input: { batchId: string; decisions: unknown; location?: StoreLocation },
  deps: { openJournal?: typeof openJournal } = {}
) {
  const location = input.location ?? (await locationFor())
  const data = await readEvaluation(input.batchId, location)
  const incoming = z
    .array(judgementSchema)
    .parse(clean(input.decisions, [process.env.REVIEW_MODEL_API_KEY ?? "", process.env.GITHUB_TOKEN ?? ""]))
  const all = new Map(data.judgements.map((value) => [value.judgementId, value]))
  const additions: Judgement[] = []
  let duplicate = 0
  for (const judgement of incoming) {
    const previous = all.get(judgement.judgementId)
    if (previous) {
      if (hashJson(previous) !== hashJson(judgement)) throw new Error("conflicting judgement ID")
      duplicate++
      continue
    }
    all.set(judgement.judgementId, judgement)
    additions.push(judgement)
  }
  validateJudgements({ ...data, judgements: [...all.values()] })
  const ordered: Judgement[] = [],
    visited = new Set(data.judgements.map(({ judgementId }) => judgementId))
  const visit = (judgement: Judgement) => {
    if (visited.has(judgement.judgementId)) return
    for (const predecessor of judgement.predecessors) visit(all.get(predecessor)!)
    visited.add(judgement.judgementId)
    ordered.push(judgement)
  }
  for (const judgement of additions) visit(judgement)
  const journal = await (deps.openJournal ?? openJournal)({
    location,
    scope: { kind: "eval", batchId: input.batchId },
    secrets: [],
    deadlineEpochMs: Date.now() + 30_000
  })
  try {
    for (const judgement of ordered) await journal.append({ kind: "judgement", judgement: json(judgement) })
  } finally {
    await journal.close()
  }
  const current = await readEvaluation(input.batchId, location)
  const exists = await lstat(current.batch.viewsDirectory).then(
    () => true,
    (error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false
      throw error
    }
  )
  if (exists) {
    await resolveStoreLocation({
      env: { REVIEW_HISTORY_DIRECTORY: current.batch.viewsDirectory },
      forbiddenCheckouts: [root]
    })
    await exportViews(current.batch.viewsDirectory, evaluationViews(current).files, false)
  }
  return {
    batchId: input.batchId,
    accepted: additions.length,
    duplicate,
    pendingAdjudications: metricsFor(current.batch, current.observations, current.judgements).pendingAdjudications
  }
}
export async function compareEvaluations(input: {
  baseline: string
  candidate: string
  baselineArm?: Arm
  candidateArm?: Arm
  out: string
  location?: StoreLocation
}) {
  const [a, b] = await Promise.all([
    readEvaluation(input.baseline, input.location),
    readEvaluation(input.candidate, input.location)
  ])
  for (const [data, arm] of [
    [a, input.baselineArm],
    [b, input.candidateArm]
  ] as const)
    if (!arm && new Set(data.batch.schedule.map((s) => s.arm)).size > 1)
      throw new Error("multi-arm comparison requires explicit arm selection")
  const result = compareMetrics(
    sealInternalEvaluation(a, input.baselineArm ?? null),
    sealInternalEvaluation(b, input.candidateArm ?? null)
  )
  await exportViews(
    input.out,
    {
      "comparison.json": result,
      "summary.md": `# Evaluation comparison\n\nVerdict: ${result.verdict}.\n\nChanged factors: ${result.changedFactors.length ? result.changedFactors.join(", ") : "none"}.\n\n${result.reasonCodes.join("\n\n")}\n`
    },
    true
  )
  return { ...result, out: resolve(input.out) }
}

export async function runEvaluation(
  input: EvaluationInput,
  deps: {
    env?: NodeJS.ProcessEnv
    review?: typeof runReview
    recheck?: (request: Extract<import("./review-engine").EngineRequest, { purpose: "eval-recheck-observation" }>) => Promise<import("./review-engine").VerifiedOutcome>
    progress?: (event: {
      batchId: string
      caseId: string
      repeat: number
      arm: string
      event: "start" | "end"
      status: string | null
    }) => void
  } = {}
) {
  const env = deps.env ?? process.env
  const config = evalConfigSchema.parse(JSON.parse(await readFile(input.configPath, "utf8")))
  const catalog = await readCaseCatalog(),
    location = await locationFor(env)
  const families = selectFamilies(catalog, input)
  const batchId = randomUUID(),
    at = new Date().toISOString()
  // Finish every local validation and fixture reconstruction before reserving exposure.
  await preflightEvaluation(input,env)
  const connection = loadModelConfiguration(env), registry = await readRegistry()
  const prices = pricesSchema.parse(JSON.parse(await readFile(join(root,"evals/prices.json"),"utf8")))
  await exportViews(input.out, {}, true)
  const repositories = new Map<string,string>()
  for (const family of families) {
    const directory = join(resolve(input.out),`fixture-${family.familyId}`)
    const commits = await createJavaEvalRepository({directory,family})
    if (hashJson(commits) !== hashJson(family.commits)) throw new Error("fixed fixture SHA mismatch")
    repositories.set(family.familyId,directory)
  }
  const journal = await openJournal({
    location,
    scope: { kind: "eval", batchId },
    secrets: [env.REVIEW_MODEL_API_KEY ?? "", env.GITHUB_TOKEN ?? ""],
    deadlineEpochMs: Date.now() + 24 * 60 * 60 * 1000
  })
  const observations: Observation[] = []
  try {
    const observed =
      input.suite === "acceptance" ? await readHistory({ location, query: { kind: "acceptance" } }) : undefined
    if (observed?.issues.some(({ code }) => code !== "incomplete-tail"))
      throw new Error("cannot establish acceptance observation history")
    const exposure = input.suite === "acceptance" ? await claimAcceptance({location,truthDigest:catalog.truthDigests.acceptance,configDigest:hashJson(config),registryDigest:hashJson(registry),previouslyObserved:acceptanceExposure(observed!.records,catalog.truthDigests.acceptance,catalog.observedTruthDigests) === "previously-observed",...(input.reservationId ? {reservationId:input.reservationId} : {})}) : {acceptance:"not-applicable" as const,exposureReceipt:null}
    if (input.suite === "acceptance") await journal.append({kind:"acceptance-observed",batchId,at,truthDigest:catalog.truthDigests.acceptance})
    const truths = await Promise.all(
      catalog.families.filter((family) => family.suite === input.suite).map(readFamilyTruth)
    )
    if (hashJson(truths) !== catalog.truthDigests[input.suite])
      throw new Error("truth changed since the catalog was frozen")
    const arms = experimentArms(config.experiment)
    const priorTasks = new Map<string, Awaited<ReturnType<typeof readFollowUpTasks>>>()
    for (const family of families)
      for (const entry of family.cases)
        priorTasks.set(
          entry.caseId,
          await readFollowUpTasks({
            familyId: family.familyId,
            caseId: entry.caseId,
            headSha: entry.headSha,
            baseSha: family.commits.base,
            defectSha: family.commits.defect,
            persistSha: family.commits.persist
          })
        )
    const expandedSchedule = families.flatMap((family) =>
      family.cases
        .filter((entry) => input.selection?.kind !== "case" || entry.caseId === input.selection.id)
        .flatMap((entry) => {
          const roots = truths
            .find((truth) => truth.familyId === family.familyId)!
            .cases.find(({ caseId }) => caseId === entry.caseId)!.roots
          return Array.from({ length: config.repeats }, (_, index) =>
            (index % 2 ? [...arms].reverse() : arms).map((arm) => ({
              observationId: hashJson({ batchId, caseId: entry.caseId, repeat: index + 1, arm }),
              caseId: entry.caseId,
              familyId: family.familyId,
              leakageGroup: family.leakageGroup,
              repeat: index + 1,
              arm,
              caseKind: truths
                .find((t) => t.familyId === family.familyId)!
                .cases.find((c) => c.caseId === entry.caseId)!.caseKind,
              tasks: [
                "discovery",
                ...(!config.experiment.startsWith("control-a") && (priorTasks.get(entry.caseId)?.length ?? 0) > 0
                  ? ["recheck"]
                  : [])
              ],
              followUps: config.experiment.startsWith("control-a") ? [] : (priorTasks.get(entry.caseId) ?? []),
              roots: roots.map(r => ({...r,locationState:"resolved"})),
              baseSha: entry.baseSha,
              headSha: entry.headSha
            }))
          ).flat()
        })
    )
    const definitions = new Map(expandedSchedule.map(({observationId:_id,repeat:_repeat,arm:_arm,tasks:_tasks,...definition}) => [definition.caseId,definition]))
    const schedule = expandedSchedule.map(({observationId,caseId,repeat,arm,tasks}) => ({observationId,caseId,repeat,arm,tasks}))
    const batch = frozenBatchSchema.parse({
      schemaVersion: 4,
      evidenceClass: "human-adjudicated",
      adapterVersion: "internal-v2",
      matcherVersion: "human-dag-v2",
      batchId,
      at,
      suite: input.suite,
      viewsDirectory: resolve(input.out),
      truthDigest: catalog.truthDigests[input.suite],
      config,
      configDigest: hashJson(config),
      prices,
      cases: [...definitions.values()],
      schedule,
      provenance: {
        gitRevision: git("rev-parse", "HEAD"),
        dirtyWorktree: git("status", "--porcelain").length > 0,
        programDigest: await hashProductSources(),
        promptDigests: await hashPromptTemplates().then((value) => ({
          discovery: value.discoverPrompt,
          verification: value.verifyPrompt
        })),
        routing: connection.routing,
        registryDigest: hashJson(registry),
        registeredVariants: registry.variants,
        registeredConfigs: registry.configs,
        exposureReceipt: exposure.exposureReceipt,
        budgetPolicy: "segment-3-budget-v1",
        acceptance: exposure.acceptance
      }
    })
    const batchFrameBytes = validateBatchFrameSize(batch)
    await journal.append({ kind: "batch-started", batch: json(batch) })
    await exportViews(input.out, { "batch.json": batch }, false)
    const paired = new Map<string, z.infer<typeof observationBodySchema>>()
    for (const scheduled of batch.schedule) {
      const slot = frozenSlot(batch,scheduled)
      deps.progress?.({
        batchId,
        caseId: slot.caseId,
        repeat: slot.repeat,
        arm: slot.arm,
        event: "start",
        status: null
      })
      await journal.append({
        kind: "observation-intent",
        batchId,
        observationId: slot.observationId,
        at: new Date().toISOString()
      })
      const started = Date.now(),
        runId = randomUUID()
      const discovery: DiscoveryPolicy =
        slot.arm === "monolithic" || slot.arm === "forced-specialists"
          ? { kind: slot.arm }
          : slot.arm === "tiered-specialists"
            ? { kind: "tiered-specialists", classifierVersion: "scope-v1" }
            : config.discovery
      const pairKey = `${slot.caseId}:${slot.repeat}`
      let body: z.infer<typeof observationBodySchema>
      try {
        const cached = paired.get(pairKey)
        if (cached) body = { ...cached, observationId: slot.observationId }
        else if (slot.arm === "full-a") {
          const outcome = await executeReview({
            purpose: "eval-discovery-observation",
            input: {
              repo: repositories.get(slot.familyId)!,
              base: slot.baseSha,
              head: slot.headSha,
              out: join(resolve(input.out), slot.observationId)
            },
            options: { runId, model: () => connection, discovery },
            experiment: { batchId, observationId: slot.observationId }
          })
          const evidence = outcome.evidence,
            selection = selectDisplayCandidates(evidence.candidates)
          body = {
            schemaVersion: 2,
            batchId,
            observationId: slot.observationId,
            at: new Date().toISOString(),
            physicalRunId: runId,
            status: outcome.terminal === "complete" && selection.cappedIds.length ? "partial" : outcome.terminal,
            failureCode: outcome.failureCode,
            candidates: evidence.candidates,
            verifications: [],
            displayedIds: outcome.terminal === "failed" ? [] : selection.displayed.map(({ id }) => id),
            duplicateIds: selection.duplicateIds,
            cappedIds: selection.cappedIds,
            candidateCap: [],
            candidateDigest: evidence.discoveryDigest,
            wallMs: evidence.durationMs,
            sessionWorkMs: evidence.runtime?.sessions.reduce((sum, session) => sum + (session.durationMs ?? 0), 0) ?? 0,
            stages:
              evidence.runtime?.sessions.map((session) => ({ stage: session.name, ms: session.durationMs ?? 0 })) ?? [],
            usage: evidence.usage,
            physicalUsage: evidence.usage,
            evidence: json({...evidence,sessions:evidence.runtime?.sessions ?? [],"versions.json":{program:evidence.versions.program,discoverPrompt:evidence.versions.discovery,verifyPrompt:evidence.versions.verification}}),
            rechecks: []
          }
        } else {
          const run = await (deps.review ?? runReview)(
            {
              repo: repositories.get(slot.familyId)!,
              base: slot.baseSha,
              head: slot.headSha,
              out: join(resolve(input.out), slot.observationId)
            },
            { runId, model: () => connection, discovery, findings: [] }
          )
          const candidates = run.discovery?.candidates ?? run.failure?.candidates ?? [],
            verifications = run.discovery?.verifications ?? run.failure?.verifications ?? []
          const runtime = run.discovery?.runtime ?? run.failure?.runtime
          const truncated = [
            "discovery-timeout",
            "verification-timeout",
            "read-budget",
            "request-budget",
            "prepare-timeout"
          ].includes(run.failure?.failure.code ?? "")
          const replay = Object.fromEntries(
            await Promise.all(
              ["configuration.json", "timing.json", "coverage.json", "versions.json", "discovery-merge.json"].map(
                async (name) => [name, JSON.parse(await readFile(join(run.runDirectory, name), "utf8"))]
              )
            )
          )
          body = {
            schemaVersion: 2,
            batchId,
            observationId: slot.observationId,
            at: new Date().toISOString(),
            physicalRunId: runId,
            status: truncated ? "budget-truncated" : run.artifacts.result.status,
            failureCode: run.failure?.failure.code ?? null,
            candidates,
            verifications,
            displayedIds: run.artifacts.result.issues.map(({ candidate }) => candidate.id),
            duplicateIds: run.discovery?.duplicateCandidateIds ?? [],
            cappedIds: run.discovery?.unreportedCandidateIds ?? [],
            candidateCap:
              (run.discovery?.merge ?? run.failure?.merge)?.dispositions.flatMap((item) =>
                item.kind === "candidate-cap" ? [item.candidate] : []
              ) ?? [],
            candidateDigest: hashJson(candidates),
            wallMs: Date.now() - started,
            sessionWorkMs: runtime?.sessions.reduce((sum, session) => sum + (session.durationMs ?? 0), 0) ?? 0,
            stages: runtime?.sessions.map((session) => ({ stage: session.name, ms: session.durationMs ?? 0 })) ?? [],
            usage: run.artifacts.result.usage,
            physicalUsage: run.artifacts.result.usage,
            evidence: json({
              ...replay,
              snapshot: run.context.snapshot,
              resultDigest: hashJson(run.artifacts.result),
              sessions: runtime?.sessions ?? [],
              readBudget: runtime?.readBudget ?? null,
              cleanup: runtime?.cleanup ?? null,
              submissions: runtime?.submissions ?? [],
              requests: runtime?.requests ?? null
            }),
            rechecks: []
          }
          if (config.experiment === "control-a-paired") paired.set(pairKey, body)
        }
        if (
          slot.arm === "paired-a" &&
          body.evidence !== null &&
          typeof body.evidence === "object" &&
          "sessions" in body.evidence
        ) {
          const selection = selectDisplayCandidates(body.candidates)
          const evidence = z
            .object({
              sessions: z.array(
                z.object({
                  name: z.string(),
                  status: z.string(),
                  usage: z.object({ kind: z.string() }).passthrough(),
                  durationMs: z.number().optional()
                })
              )
            })
            .parse(body.evidence)
          const discover = evidence.sessions.find(({ name }) => name === "discover")
          const coverage = z
            .object({
              "coverage.json": z.object({
                incompletePaths: z.array(z.object({ path: z.string(), reason: z.string() }))
              }),
              readBudget: z
                .object({ exhausted: z.boolean(), records: z.array(z.object({ pending: z.boolean() })) })
                .nullable()
            })
            .parse(body.evidence)
          const partial =
            coverage["coverage.json"].incompletePaths.length > 0 ||
            coverage.readBudget?.exhausted ||
            coverage.readBudget?.records.some(({ pending }) => pending) ||
            selection.cappedIds.length > 0
          body = {
            ...body,
            rechecks: [],
            status: discover?.status === "complete" ? (partial ? "partial" : "complete") : body.status,
            failureCode: discover?.status === "complete" ? null : body.failureCode,
            verifications: [],
            displayedIds: discover?.status === "complete" ? selection.displayed.map(({ id }) => id) : [],
            duplicateIds: selection.duplicateIds,
            cappedIds: selection.cappedIds,
            wallMs: Math.max(
              0,
              body.wallMs -
                evidence.sessions
                  .filter(({ name }) => name !== "discover")
                  .reduce((sum, session) => sum + (session.durationMs ?? 0), 0)
            ),
            sessionWorkMs: discover?.durationMs ?? 0,
            stages: body.stages.filter(({ stage }) => stage === "discover"),
            usage: discover ? historyUsageSchema.parse(discover.usage) : body.usage
          }
        }
      } catch (error) {
        body = {
          schemaVersion: 2,
          batchId,
          observationId: slot.observationId,
          at: new Date().toISOString(),
          physicalRunId: runId,
          status: "failed",
          failureCode: "execution-failed",
          candidates: [],
          verifications: [],
          displayedIds: [],
          duplicateIds: [],
          cappedIds: [],
          candidateCap: [],
          candidateDigest: hashJson([]),
          wallMs: Date.now() - started,
          sessionWorkMs: 0,
          stages: [],
          usage: { kind: "unknown", reason: "execution failed before settled evidence" },
          physicalUsage: { kind: "unknown", reason: "execution failed before settled evidence" },
          evidence: { failure: error instanceof Error ? error.message : "execution failed" },
          rechecks: observationRechecks(slot, [])
        }
        if (config.experiment === "control-a-paired") paired.set(pairKey, body)
      }
      body.rechecks = []
      const recheckRuns = []
      for (const task of slot.tasks.includes("recheck") ? slot.followUps : []) {
        const recheckRunId = randomUUID(), recheckStarted = Date.now()
        try {
          const outcome = await (deps.recheck ?? executeReview)({purpose:"eval-recheck-observation",prior:task.prior,input:{repo:repositories.get(slot.familyId)!,base:task.baseSha,head:task.headSha,out:join(resolve(input.out),`${slot.observationId}-recheck-${task.taskId}`)},options:{runId:recheckRunId,model:()=>connection}})
          const run = outcome.run
          const results = run.discovery?.rechecks ?? run.failure?.rechecks ?? []
          body.rechecks.push(...observationRechecks({followUps:[task]},results))
          recheckRuns.push({taskId:task.taskId,physicalRunId:recheckRunId,usage:run.artifacts.result.usage,wallMs:Date.now()-recheckStarted,status:run.artifacts.result.status,evidence:json({results,"versions.json":run.artifacts.result.versions,configuration:JSON.parse(await readFile(join(run.runDirectory,"configuration.json"),"utf8")),sessions:run.discovery?.runtime.sessions ?? run.failure?.runtime?.sessions ?? []})})
        } catch(error) {
          body.rechecks.push(...observationRechecks({followUps:[task]},[]))
          recheckRuns.push({taskId:task.taskId,physicalRunId:recheckRunId,usage:{kind:"unknown",reason:"recheck execution failed"},wallMs:Date.now()-recheckStarted,status:"failed",evidence:{failure:error instanceof Error ? error.message : "recheck failed"}})
        }
      }
      if (recheckRuns.length) body.evidence = json({...z.record(z.string(),z.json()).parse(body.evidence),recheckRuns})
      if (slot.arm === "paired-a") body = { ...body, rechecks: [] }
      body = observationBodySchema.parse(clean(body, [connection.apiKey, env.GITHUB_TOKEN ?? ""]))
      body.candidateDigest = hashJson(body.candidates)
      const observation = observationSchema.parse({ ...body, digest: hashJson(body) })
      await journal.append({ kind: "observation-finished", observation: json(observation) })
      observations.push(observation)
      deps.progress?.({
        batchId,
        caseId: slot.caseId,
        repeat: slot.repeat,
        arm: slot.arm,
        event: "end",
        status: observation.status
      })
    }
    for (const directory of repositories.values()) await rm(directory, { recursive: true })
    const failed = observations.filter(({ status }) => status === "failed").length
    const status = failed
      ? "failed"
      : observations.some(({ status }) => status === "partial" || status === "budget-truncated")
        ? "partial"
        : "complete"
    await journal.append({ kind: "batch-finished", batchId, at: new Date().toISOString(), status })
    await journal.close()
    const {metrics,files} = evaluationViews({batch,observations,judgements:[]})
    await exportViews(input.out,files,false)
    return {
      batchId,
      status,
      scheduled: batch.schedule.length,
      batchFrameBytes,
      completed: observations.length,
      failed,
      unfinished: 0,
      pendingAdjudications: metrics.pendingAdjudications,
      out: resolve(input.out),
      history: { kind: "committed" },
      exitCode: status !== "complete" ? 1 : 0
    }
  } catch (error) {
    await journal.close().catch(() => {})
    throw error
  } finally {
    for (const directory of repositories.values()) await rm(directory,{recursive:true,force:true})
  }
}

export async function reserveEvaluation(input:{configPath:string;slots?:number},env:NodeJS.ProcessEnv=process.env) {
  const config=evalConfigSchema.parse(JSON.parse(await readFile(input.configPath,"utf8"))),catalog=await readCaseCatalog(),registry=await readRegistry(),location=await locationFor(env)
  if (!registry.configs.includes(hashJson(config))) throw new Error("unregistered reservation config")
  const history=await readHistory({location,query:{kind:"acceptance"}})
  if (history.issues.some(i=>i.code!=="incomplete-tail")) throw new Error("cannot establish acceptance observation history")
  return reserveAcceptance({location,truthDigest:catalog.truthDigests.acceptance,configDigest:hashJson(config),registryDigest:hashJson(registry),slots:input.slots ?? 2,previouslyObserved:acceptanceExposure(history.records,catalog.truthDigests.acceptance,catalog.observedTruthDigests)==="previously-observed"})
}
