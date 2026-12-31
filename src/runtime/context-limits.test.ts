import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveModelRouting } from "../model-routing"
import { runIsolatedWorker } from "./worker-process"
import { resultToolResponse, resultToolsResponse } from "./test-provider"

test("completed tool repeats use charged pointers while options and clipped reads stay distinct", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-completed-tools-"))
  const materialDirectory = join(root, "material")
  await mkdir(join(materialDirectory, "head"), { recursive: true })
  await writeFile(join(materialDirectory, "head/code.txt"), "match\n".repeat(260))
  await writeFile(join(materialDirectory, "head/long.txt"), "a".repeat(3_200) + "\n")
  const calls = [
    ["read", { path: "head/code.txt" }],
    ["read", { path: "./head/code.txt", offset: 1, limit: 200 }],
    ["read", { path: "head/code.txt", offset: 201, limit: 1_000 }],
    ["grep", { path: "head", pattern: "match", limit: 400 }],
    ["grep", { path: "head", pattern: "match", limit: 400 }],
    ["glob", { path: "head", pattern: "**/*.txt", hidden: false }],
    ["glob", { path: "head", pattern: "**/*.txt", hidden: true }],
    ["read", { path: "head/long.txt" }],
    ["read", { path: "head/long.txt" }],
  ] as const
  const requests: string[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.text())
    const call = calls[requests.length - 1]
    if (call?.[0] === "grep") return resultToolsResponse([
      { name: "grep", arguments: JSON.stringify(call[1]) },
      { name: "glob", arguments: JSON.stringify({ path: "head", pattern: "**/*.txt", limit: 1 }) },
    ])
    if (call) return resultToolResponse(call[0], JSON.stringify(call[1]))
    if (requests.length === 10) return resultToolResponse("review_submit_discovery", '{"candidates":[]}')
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } })
  } })
  try {
    const result = await runIsolatedWorker({
      materialDirectory, runDirectory: root, apiKey: "loopback-test-key",
      routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "scripted", REVIEW_MODEL_BASE_URL: "http://127.0.0.1:" + server.port + "/v1", REVIEW_MODEL_ID: "primary" } }),
      readLimits: { perToolBytes: 2_500, totalBytes: 32_768, readLines: 200, grepMatches: 50, globMatches: 50 },
      prompts: [{ name: "discover", text: "Read and submit." }],
    })
    expect(result.status).toBe("complete")
    const records = result.readBudget.records
    const reads = records.filter(({ tool }) => tool === "read")
    const completedGlobs = records.filter(({ tool, limit }) => tool === "glob" && limit === 50)
    expect(records).toHaveLength(calls.length + 2)
    expect(reads[0]).toMatchObject({ limit: 200, lastLine: 200, truncationKind: "pagination" })
    expect(reads[1]!.returnedBytes).toBeLessThan(200)
    expect(requests[2]).toContain("Exact repeat of completed read call")
    expect(requests[2]).toContain("Continue with offset 201")
    expect(reads[2]).toMatchObject({ limit: 250, firstLine: 201, lastLine: 260 })
    for (const [tool, limit] of [["grep", 50], ["glob", 1]] as const) {
      const searches = records.filter((record) => record.tool === tool && record.limit === limit)
      expect(searches).toHaveLength(2)
      for (const record of searches) expect(record).toMatchObject({ truncationKind: "search-limit", truncated: true, pending: false })
      expect(searches[1]!.returnedBytes).toBe(searches[0]!.returnedBytes)
      expect(requests[5]).not.toContain("Exact repeat of completed " + tool + " call")
    }
    expect(requests[5]?.match(/Consider using a more specific path or pattern\./gu)).toHaveLength(4)
    expect(completedGlobs[0]!.returnedBytes).toBe(completedGlobs[1]!.returnedBytes)
    expect(requests[7]).not.toContain("Exact repeat of completed glob call")
    expect(reads[3]!.truncated).toBe(true)
    expect(reads[4]).toMatchObject({ truncated: true, returnedBytes: reads[3]!.returnedBytes })
    expect(records.every(({ returnedBytes }) => returnedBytes <= 2_500)).toBe(true)
    expect(records.reduce((sum, { returnedBytes }) => sum + returnedBytes, 0)).toBe(result.readBudget.consumedBytes)
    expect(result.readBudget.consumedBytes).toBeLessThanOrEqual(32_768)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 25_000)
