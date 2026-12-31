import { expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prepareContext } from "../context"
import { buildDiscoveryPrompts } from "../discovery"
import { createServiceContextRepositories, fixtureGit, readServiceFamilies, readServiceTruth } from "./service-context-eval"

test("all service snapshots have fixed disjoint ranges, executable oracles, and isolated contract material", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "service-fixtures-"))
  try {
    const families = (await Promise.all(["development", "holdout"].map(split => readServiceFamilies(split as "development" | "holdout")))).flat()
    expect(new Set(families.map(f => f.service)).size).toBe(8)
    expect(new Set(families.map(f => f.sibling)).size).toBe(8)
    for (const family of families) {
      const fixture = await createServiceContextRepositories(join(scratch, family.familyId), family)
      const truth = await readServiceTruth(family)
      expect(fixture.cases).toHaveLength(3)
      for (const entry of fixture.cases) for (const range of entry.ranges) {
        const target = fixtureGit(fixture.target, "show", range.headSha + ":" + family.targetPath)
        const sibling = fixtureGit(fixture.sibling, "show", entry.siblingSha + ":contract.js")
        expect(sibling).toBe(fixture.bundle.sources[0]!.text)
        const callSite = family.category === "cycle" || family.category === "loop" ? "run(['x', 'y'], api);" : ""
        const verify = new Function(target.replace("export ", "") + "\n" + sibling.replaceAll("export ", "") +
          "\nconst run = " + family.symbol + "; const calls = []; const api = new Proxy({}, { get: (_, name) => (...args) => { calls.push(name); return args } });\n" + callSite + "\nreturn " + truth.oracle)
        expect(verify()).toBe(entry.kind !== "defect")
        const out = join(scratch, family.familyId + "-" + entry.kind + "-" + range.arm)
        const context = await prepareContext({ repo: fixture.target, base: range.baseSha, head: range.headSha, out })
        const material = join(out, "material")
        const prompts = await buildDiscoveryPrompts(context, material)
        expect(context.serviceContextDigest).toBe(range.arm === "b" ? fixture.bundle.bundleDigest : null)
        expect(context.status).toBe("complete")
        expect(JSON.stringify(prompts)).not.toContain(truth.sentinel)
        expect(JSON.stringify(prompts)).not.toContain(truth.oracle)
        for (const file of await readdir(material, { recursive: true, withFileTypes: true })) {
          if (!file.isFile()) continue
          const content = await readFile(join(file.parentPath, file.name), "utf8")
          expect(content).not.toContain(truth.sentinel)
          if (range.arm === "a") expect(content).not.toContain(sibling.trim())
        }
      }
    }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 40_000)

test("paired provider requests never contain the sibling contract in Arm A or truth in either arm", async () => {
  const { runReview } = await import("../review")
  const { loadModelConfiguration } = await import("../runtime/worker-process")
  const { resultToolResponse } = await import("../runtime/test-provider")
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "service-provider-"))
  const captured: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const text = await request.text()
    captured.push(text)
    const body = JSON.parse(text)
    if (body.tool_choice === "none") return new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
    return resultToolResponse("review_submit_discovery", '{"candidates":[]}')
  } })
  try {
    const family = (await readServiceFamilies("holdout"))[0]!
    const truth = await readServiceTruth(family)
    const fixture = await createServiceContextRepositories(join(scratch, "fixture"), family)
    const entry = fixture.cases[0]!
    const model = () => loadModelConfiguration({ REVIEW_MODEL_BASE_URL: "http://127.0.0.1:" + server.port + "/v1", REVIEW_MODEL_ID: "model", REVIEW_MODEL_API_KEY: "{{SECRET_ab3536cd}}" })
    for (const range of entry.ranges) {
      captured.length = 0
      const result = await runReview({ repo: fixture.target, base: range.baseSha, head: range.headSha, out: join(scratch, range.arm) }, { model })
      expect(result.artifacts.result.status).toBe("complete")
      expect(captured.length).toBeGreaterThan(0)
      expect(captured.join("\n")).not.toContain(truth.sentinel)
      expect(captured.join("\n")).not.toContain(truth.oracle)
      expect(captured.join("\n").includes(entry.sourceId)).toBe(range.arm === "b")
    }
  } finally { await server.stop(true); await rm(scratch, { recursive: true, force: true }) }
}, 20_000)
