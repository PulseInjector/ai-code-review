import { randomUUID } from "node:crypto"
import { appendFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { openJournal, resolveStoreLocation } from "../local-store"

if (import.meta.main) {
  const [root, mode] = process.argv.slice(2)
  if (!root) throw new Error("history writer needs a directory")
  const location = await resolveStoreLocation({ env: { REVIEW_HISTORY_DIRECTORY: root }, forbiddenCheckouts: [] })
  const journal = await openJournal({ location, scope: { kind: "review" }, deadlineEpochMs: Date.now() + 60_000, secrets: [] })
  for (let index = 0; index < 5; index++) await journal.append({ kind: "run-started", runId: randomUUID(), at: new Date().toISOString(), repository: { path: "/synthetic" }, versions: { payload: "x".repeat(9_000) } })
  if (mode === "crash") {
    const directory = join(root, "journals", "review")
    const name = (await readdir(directory)).find((name) => name.includes(`-${process.pid}-`))
    if (!name) throw new Error("writer shard missing")
    await appendFile(join(directory, name), '{"version":1,"partial":')
    console.log("ready")
    await new Promise(() => {})
  } else await journal.close()
}
