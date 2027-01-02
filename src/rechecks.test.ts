import { resolveModelRouting } from "./model-routing"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyRecheck, createFinding, findingIdSchema, generationIdSchema } from "./state"
import { batchesOfFour, completeRechecks, planDueFindings, validateRecheckValue } from "./rechecks"
import { runReview } from "./review"
import { resultToolResponse } from "./runtime/test-provider"
import { requestLimits } from "./budget-policy"
import { createBudget, systemClock } from "./budget"
import { createJavaReviewRepository } from "./fixtures/java-review"
import { runIsolatedWorker } from "./runtime/worker-process"
import { hashJson } from "./canonical-json"
import { serviceContextFixture } from "./fixtures/service-context"
import { serviceContextCatalog } from "./service-context"

const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
const reference = { side: "head" as const, path: "Service.java", startLine: 1, endLine: 1, excerpt: "return null;" }
const generation = generationIdSchema.parse(`G${"a".repeat(64)}`)
function finding(number: number) {
  return createFinding({ id: findingIdSchema.parse(`${generation}-${number}`), generation, snapshot, issue: {
    candidate: { id: `C-${number}`, changeLocation: reference, citations: [reference], rootCause: "nullable collection", trigger: "empty input", consequence: "iteration fails" },
    verification: { candidateId: `C-${number}`, decision: "keep", evidence: [reference], reason: "unguarded caller" },
  } })
}

test("due ordering keeps deferred findings and uses touched paths, assessment, time, and number", () => {
  const first = finding(1)
  const second = { ...finding(2), path: "Touched.java", lastRecheckedAt: "2026-01-01T00:00:00Z" }
  const third = { ...finding(3), lastRecheckedAt: "2026-01-01T00:00:00Z" }
  expect(planDueFindings([third, second, first], ["Touched.java"]).map(({ id }) => id)).toEqual([second.id, first.id, third.id])
  const integrationTouched = { ...third, externalBinding: { bundleDigest: hashJson("bundle"), integrationPath: "src/Integration.java", sourceIds: ["orders"] } }
  expect(planDueFindings([first, integrationTouched], ["src/Integration.java"]).map(({ id }) => id)).toEqual([integrationTouched.id, first.id])
  for (const count of [0, 1, 4, 5]) expect(batchesOfFour(Array.from({ length: count }, (_, index) => finding(index + 1))).map((batch) => batch.length)).toEqual(count === 0 ? [] : count <= 4 ? [count] : [4, 1])
})

test("rechecks reject foreign IDs, stale revisions, wrong snapshots, duplicate IDs, and bad citations", async () => {
  const root = await mkdtemp(join(tmpdir(), "recheck-validation-"))
  await mkdir(join(root, "head"))
  await writeFile(join(root, "head/Service.java"), "return null;\n")
  const due = [finding(1)]
  const validation = { deletedAnchors: [], snapshot: { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }, changedHeadPaths: [], includedFiles: [{ side: "head" as const, path: "Service.java" }] }
  const result = { findingId: due[0]!.id, trackingRevision: 0, snapshot, verdict: "persists", reason: "still nullable", evidence: [reference] }
  try {
    const valid = await validateRecheckValue({ results: [result] }, due, snapshot, validation, root)
    expect(valid[0]?.code.kind).toBe("persists")
    expect(completeRechecks(due, [], snapshot)[0]?.code).toMatchObject({ kind: "unknown", notRun: true, lastConclusive: due[0]!.evidence })
    for (const invalid of [
      { ...result, findingId: finding(2).id }, { ...result, trackingRevision: 1 },
      { ...result, snapshot: { ...snapshot, headSha: "c".repeat(40) } },
      { ...result, evidence: [{ ...reference, excerpt: "not the source" }] },
    ]) await expect(validateRecheckValue({ results: [invalid] }, due, snapshot, validation, root)).rejects.toThrow()
    await expect(validateRecheckValue({ results: [result, result] }, due, snapshot, validation, root)).rejects.toThrow()
    const unknown = await validateRecheckValue({ results: [{ ...result, verdict: "unknown", evidence: [] }] }, due, snapshot, validation, root)
    expect(unknown[0]?.code).toMatchObject({ kind: "unknown", notRun: false })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("stale service findings stay open unless fixed local evidence proves removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "service-recheck-"))
  try {
    await mkdir(join(root, "head/src"), { recursive: true })
    const file = join(root, "head/Service.java")
    const original = serviceContextFixture()
    const { bundleDigest, ...body } = original
    const updatedTopology = { ...body, edges: [{ id: "billing-orders", from: "billing", to: "orders", sourceId: "orders", startLine: 1, endLine: 1 }] }
    const changedBundle = { ...updatedTopology, bundleDigest: hashJson(updatedTopology) }
    const changedSource = serviceContextFixture({ orders: "The upstream contract changed.\n" })
    const prior = { ...finding(1), externalBinding: { bundleDigest, integrationPath: "Service.java", sourceIds: ["orders"] } }
    const validation = { snapshot, deletedAnchors: [], changedHeadPaths: [], includedFiles: [reference] }
    const result = { findingId: prior.id, trackingRevision: 0, snapshot, verdict: "addressed", reason: "Integration removed", evidence: [reference] }
    const closedAt = "2026-01-01T00:00:00Z"
    await writeFile(file, "return null;\n")
    const [unchanged] = await validateRecheckValue({ results: [{ ...result, verdict: "persists" }] }, [prior], snapshot, { ...validation, serviceContext: serviceContextCatalog(original) }, root)
    expect(unchanged?.code.kind).toBe("persists")

    for (const bundle of [null, changedSource, changedBundle]) {
      const serviceContext = bundle ? serviceContextCatalog(bundle) : undefined
      const current = { ...validation, serviceContext }
      const serviceContextDigest = bundle?.bundleDigest ?? null
      for (const verdict of ["addressed", "persists"]) {
        await expect(validateRecheckValue({ results: [{ ...result, verdict }] }, [prior], snapshot, current, root)).rejects.toThrow("changed service binding")
      }
      const [unknown] = await validateRecheckValue({ results: [{ ...result, verdict: "unknown", evidence: [] }] }, [prior], snapshot, current, root)
      const updated = applyRecheck({ finding: prior, result: unknown!, closedAt, serviceContextDigest })
      expect(updated).toMatchObject({ tracking: { state: "open" }, externalBinding: prior.externalBinding, code: { kind: "unknown" } })

      const fabricated = { ...unchanged!, independentLocalProof: "local-code-removed" as const,
        code: { kind: "addressed" as const, evidence: prior.evidence } }
      expect(() => applyRecheck({ finding: prior, result: fabricated, closedAt, serviceContextDigest })).toThrow("stale external binding")
    }

    await writeFile(file, "// Integration removed.\nreturn null;\n")
    const cited = { ...result, evidence: [{ ...reference, excerpt: "// Integration removed." }] }
    await expect(validateRecheckValue({ results: [cited] }, [prior], snapshot, validation, root)).rejects.toThrow("changed service binding")
    await writeFile(file, "// Integration removed.\n\n")
    const [addressed] = await validateRecheckValue({ results: [{ ...cited, evidence: [{ ...cited.evidence[0]!, endLine: 2, excerpt: "// Integration removed.\n" }] }] }, [prior], snapshot, validation, root)
    expect(addressed?.independentLocalProof).toBe("local-code-removed")
    expect(applyRecheck({ result: addressed!, finding: prior, closedAt, serviceContextDigest: null }).tracking).toMatchObject({ state: "closed", reason: "code-fixed" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("stale binding removal proof remains anchored to the integration path after auxiliary rechecks", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-anchor-recheck-"))
  try {
    await mkdir(join(root, "head"))
    const integration = { ...reference, path: "Integration.java", excerpt: "class Integration { void call() {} }" }
    const helper = { ...reference, path: "Helper.java", excerpt: "// helper only\n" }
    await writeFile(join(root, "head/Integration.java"), `${integration.excerpt}\n`)
    await writeFile(join(root, "head/Helper.java"), helper.excerpt)
    const oldBundle = hashJson("old service bundle")
    const prior = { ...finding(1), externalBinding: { bundleDigest: oldBundle, integrationPath: integration.path, sourceIds: ["orders"] } }
    const validation = { snapshot, deletedAnchors: [], changedHeadPaths: [], includedFiles: [integration, helper] }
    const result = { findingId: prior.id, trackingRevision: 0, snapshot, verdict: "persists" as const, reason: "The integration remains", evidence: [helper] }
    const [persisted] = await validateRecheckValue({ results: [result] }, [prior], snapshot, { ...validation, serviceContext: { bundleDigest: oldBundle } as never }, root)
    const updated = applyRecheck({ finding: prior, result: persisted!, closedAt: "2026-12-02T00:00:00Z", serviceContextDigest: oldBundle })
    expect(updated.path).toBe(helper.path)
    expect(updated.externalBinding).toEqual(prior.externalBinding)

    const staleValidation = { ...validation, serviceContext: undefined }
    const helperRemoval = { ...result, verdict: "addressed" as const, reason: "Helper file is empty of code", evidence: [helper] }
    await expect(validateRecheckValue({ results: [helperRemoval] }, [updated], snapshot, staleValidation, root)).rejects.toThrow("changed service binding")
    const integrationStillPresent = { ...result, verdict: "addressed" as const, reason: "Integration file still contains code", evidence: [integration] }
    await expect(validateRecheckValue({ results: [integrationStillPresent] }, [updated], snapshot, staleValidation, root)).rejects.toThrow("changed service binding")
    const forgedProof = { findingId: updated.id, trackingRevision: updated.trackingRevision, snapshot, independentLocalProof: "local-code-removed" as const,
      code: { kind: "addressed" as const, evidence: { snapshot, reference: helper, summary: "Helper only" } } }
    expect(() => applyRecheck({ finding: updated, result: forgedProof, closedAt: "2026-12-03T00:00:00Z", serviceContextDigest: null })).toThrow("stale external binding")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("a cross-file finding closes only when its integrationPath file is empty of code", async () => {
  const root = await mkdtemp(join(tmpdir(), "cross-file-integration-proof-"))
  try {
    await mkdir(join(root, "head/src"), { recursive: true })
    const integration = { side: "head" as const, path: "src/A.java", startLine: 1, endLine: 1, excerpt: "class A { void call() {} }" }
    const evidence = { side: "head" as const, path: "src/B.java", startLine: 1, endLine: 1, excerpt: "class B { void use() {} }" }
    await writeFile(join(root, "head", integration.path), `${integration.excerpt}\n`)
    await writeFile(join(root, "head", evidence.path), `${evidence.excerpt}\n`)
    const source = { sourceId: "orders", sourceDigest: hashJson("orders"), startLine: 1, endLine: 1, excerpt: "contract" }
    const issue = { candidate: { id: "C-cross", changeLocation: integration, citations: [integration], trigger: "contract call", consequence: "wrong response", rootCause: "integration mismatch", externalCitations: [source] },
      verification: { candidateId: "C-cross", decision: "keep" as const, reason: "verified in the helper", evidence: [evidence], externalEvidence: [source] } }
    const prior = createFinding({ id: findingIdSchema.parse(`${generation}-22`), generation, issue, snapshot, serviceContextDigest: hashJson("old bundle") })
    const validation = { snapshot, deletedAnchors: [], changedHeadPaths: [], includedFiles: [integration, evidence] }
    const result = { findingId: prior.id, trackingRevision: 0, snapshot, verdict: "addressed" as const, reason: "Removed", evidence: [{ ...evidence, excerpt: "// helper only" }] }
    await writeFile(join(root, "head", evidence.path), "// helper only\n")
    await expect(validateRecheckValue({ results: [result] }, [prior], snapshot, validation, root)).rejects.toThrow("changed service binding")
    const helperProof = { findingId: prior.id, trackingRevision: 0, snapshot, independentLocalProof: "local-code-removed" as const,
      code: { kind: "addressed" as const, evidence: { snapshot, reference: { ...evidence, excerpt: "// helper only" }, summary: "Helper was emptied" } } }
    expect(() => applyRecheck({ finding: prior, result: helperProof, closedAt: "2026-12-02T00:00:00Z", serviceContextDigest: null })).toThrow("stale external binding")
    await writeFile(join(root, "head", integration.path), "// integration removed\n\n")
    const integrationProof = { ...result, evidence: [{ ...integration, endLine: 2, excerpt: "// integration removed\n" }] }
    const [accepted] = await validateRecheckValue({ results: [integrationProof] }, [prior], snapshot, validation, root)
    expect(accepted?.independentLocalProof).toBe("local-code-removed")
    const closed = applyRecheck({ finding: prior, result: accepted!, closedAt: "2026-12-02T00:00:00Z", serviceContextDigest: null })
    expect(closed.tracking).toMatchObject({ state: "closed", reason: "code-fixed" })
    expect(closed.externalBinding).toEqual(prior.externalBinding)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("production worker independently rechecks five IDs in two batches before discovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "recheck-worker-"))
  const repository = join(root, "repo")
  const commits = await createJavaReviewRepository(repository)
  const code = { ...reference, path: "src/example/OrderService.java", startLine: 11, endLine: 11, excerpt: "      return null;" }
  const prior = Array.from({ length: 5 }, (_, index) => ({ ...finding(index + 1), path: code.path, evidence: { snapshot, reference: code, summary: "nullable" } }))
  const calls: string[] = []
  const submitted = new Set<string>()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 404 })
    const body = await request.text()
    const recheck = body.includes("Recheck each supplied finding")
    const discover = body.includes("review_submit_discovery") && !body.includes("Candidates from the preceding") && !recheck
    const ids = prior.filter(({ id }) => body.includes(id))
    const key = recheck ? `recheck-${ids.length}` : discover ? "discover" : "verify"
    if (submitted.has(key)) return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
    submitted.add(key)
    calls.push(key)
    const current = { baseSha: commits.baseSha, headSha: commits.defectSha, mergeBaseSha: commits.baseSha }
    return recheck ? resultToolResponse("review_submit_rechecks", JSON.stringify({ results: ids.map(({ id }) => ({ findingId: id, trackingRevision: 0, snapshot: current, verdict: "persists", reason: "still nullable", evidence: [code] })) }))
      : resultToolResponse(discover ? "review_submit_discovery" : "review_submit_verification", discover ? '{"candidates":[]}' : '{"verifications":[]}')
  } })
  try {
    const run = await runReview({ repo: repository, base: commits.baseSha, head: commits.defectSha, out: join(root, "run") }, {
      findings: prior, timing: { kind: "shared", budget: createBudget(systemClock, 600_000) },
      model: () => ({ apiKey: "local-scripted-key", routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "review" } }) }),
    })
    expect(run.discovery?.rechecks.map(({ code }) => code.kind)).toEqual(Array(5).fill("persists"))
    expect(calls).toEqual(["recheck-4", "recheck-1", "discover"])
    expect(run.discovery?.runtime.status).toBe("complete")
    expect(run.discovery?.runtime.sessions.map(({ name }) => name)).toEqual(["recheck-0", "recheck-1", "discover"])
    expect(run.discovery?.runtime.sessions.filter(({ name }) => name.startsWith("recheck")).every(({ durationMs }) => durationMs! <= requestLimits.batchMs)).toBe(true)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 30_000)

test.each(["headers", "stream"])("the installed SDK retries stalled %s within per-attempt deadlines", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "request-deadline-"))
  const material = join(root, "material")
  await mkdir(material)
  let count = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 404 })
    count++
    if (mode === "headers") return new Promise<Response>(() => {})
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"pending"},"finish_reason":null}]}\n\n'))
    } }), { headers: { "content-type": "text/event-stream" } })
  } })
  const start = Date.now()
  try {
    const result = await runIsolatedWorker({ runDirectory: root, materialDirectory: material,
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, REVIEW_MODEL_ID: "review" } }), apiKey: "local-key",
      timeoutMs: 10_000, cleanupGraceMs: 1_000, phaseDeadlines: { prepareInitEpochMs: start + 5_000, discoveryEpochMs: start + 8_000,
        analysisStopEpochMs: start + 8_000, workerKillEpochMs: start + 9_000, finalEpochMs: start + 10_000,
        requestLimits: { requestMs: 300, sendAdmissionMs: 100, batchMs: 2_000, batchAdmissionMs: 100 } },
      prompts: [{ name: "smoke", text: "Reply once." }],
    })
    expect(count).toBe(3)
    expect(result.status).not.toBe("complete")
    expect(Date.now() - start).toBeLessThan(7_000)
    const attempts = result.requests.records.filter(({ kind }) => kind === "primary")
    expect(attempts).toHaveLength(3)
    expect(attempts.map(({ attempt }) => attempt)).toEqual([1, 2, 3])
    expect(attempts.map(({ outcome, failureClass }) => ({ outcome, failureClass }))).toEqual(Array(3).fill({ outcome: "transport-error", failureClass: "transport" }))
    expect(attempts[1]?.deadlineEpochMs).toBeGreaterThan(attempts[0]?.deadlineEpochMs ?? Number.POSITIVE_INFINITY)
    expect(attempts[2]?.deadlineEpochMs).toBeGreaterThan(attempts[1]?.deadlineEpochMs ?? Number.POSITIVE_INFINITY)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 15_000)

test("blind recheck validation keeps unknown-model and unknown-not-run distinct",async()=>{
 const root=await mkdtemp(join(tmpdir(),"blind-recheck-unknown-"))
 try{
  await mkdir(join(root,"head"));await writeFile(join(root,"head/Service.java"),"return null;\n")
  const due=[finding(1),finding(2)],validation={snapshot,deletedAnchors:[],changedHeadPaths:[],includedFiles:[{side:"head" as const,path:"Service.java"}]}
  const results=await validateRecheckValue({results:[{findingId:due[0]!.id,trackingRevision:0,snapshot,verdict:"unknown",reason:"Current evidence is insufficient.",evidence:[]}]},due,snapshot,validation,root)
  const complete=completeRechecks(due,results,snapshot)
  expect(complete.map(r=>r.code.kind==="unknown"?r.code.notRun:null)).toEqual([false,true])
  expect(complete.map(r=>r.code.kind==="unknown"?r.code.lastConclusive:null)).toEqual(due.map(f=>f.evidence))
 }finally{await rm(root,{recursive:true,force:true})}
})
