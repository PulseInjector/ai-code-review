import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveModelRouting } from "../model-routing"
import { runIsolatedWorker } from "./worker-process"
import { resultToolResponse } from "./test-provider"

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
    expect(records).toHaveLength(calls.length)
    expect(records[0]).toMatchObject({ limit: 200, lastLine: 200, truncationKind: "pagination" })
    expect(records[1]!.returnedBytes).toBeLessThan(200)
    expect(requests[2]).toContain("Exact repeat of completed read call")
    expect(requests[2]).toContain("Continue with offset 201")
    expect(records[2]).toMatchObject({ limit: 250, firstLine: 201, lastLine: 260 })
    for (const record of records.slice(3, 5)) expect(record).toMatchObject({ limit: 50, truncated: true })
    expect(records[5]!.returnedBytes).toBe(records[6]!.returnedBytes)
    expect(requests[7]?.match(/Exact repeat of completed glob call/gu)).toBeNull()
    expect(records[7]!.truncated).toBe(true)
    expect(records[8]).toMatchObject({ truncated: true, returnedBytes: records[7]!.returnedBytes })
    expect(records.reduce((sum, { returnedBytes }) => sum + returnedBytes, 0)).toBe(result.readBudget.consumedBytes)
  } finally { await server.stop(true); await rm(root, { recursive: true, force: true }) }
}, 25_000)
