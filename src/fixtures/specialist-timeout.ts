import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { DiscoveryWorker } from "../discovery"
import { emptyReadBudget, sumUsage, type RuntimeResult } from "../runtime/contracts"
import { knownUsage } from "./usage"

export const specialistTimeoutWorker: DiscoveryWorker = async (options) => {
  const path = "src/example/OrderService.java"
  const lines = (await readFile(join(options.materialDirectory, "head", path), "utf8")).trimEnd().split("\n")
  const startLine = lines.findIndex((line) => line.includes("return null;")) + 1
  if (!startLine || options.discovery?.plan.kind !== "specialists") throw new Error("specialist timeout fixture needs the Java defect and specialist plan")
  const reference = { side: "head" as const, path, startLine, endLine: startLine, excerpt: lines[startLine - 1]! }
  const sessions: RuntimeResult["sessions"] = options.discovery.jobs.map(({ role }) => ({ name: `discover-${role}`, status: "complete", usage: knownUsage(2, 1),
    text: JSON.stringify({ candidates: Array.from({ length: role === "contract" ? 2 : 8 }, (_, index) => ({ id: `C-${index + 1}`, changeLocation: reference, citations: [reference], rootCause: `cause ${role === "contract" ? index + 8 : index}`, trigger: "missing customer", consequence: "null iteration" })) }) }))
  sessions.push({ name: "verify", status: "timeout", code: "verification-timeout", error: "verification stopped after specialist merge", usage: { kind: "unknown", reason: "deadline" } })
  return { status: "timeout", code: "verification-timeout", error: "verification stopped after specialist merge", sessions, usage: sumUsage(sessions), readBudget: emptyReadBudget(), cleanup: { hostClosed: true, forced: false }, checkpointSequence: 4, submissions: [], requests: { records: [], capped: false }, phaseDeadlines: options.phaseDeadlines ?? null }
}
