import { expect, test } from "bun:test"
import { collectFeedback, isReviewTriggerCommand, parseFeedback, type FeedbackComment } from "./feedback"
import { applyFeedback, createFinding, findingIdSchema, generationIdSchema } from "./state"
import { commentIdSchema } from "./identity"
import { hashText } from "./canonical-json"

const generation = generationIdSchema.parse(`G${"a".repeat(64)}`)

test("active trigger grammar is single-line and never generates feedback rejection or permission reads", async () => {
  for (const body of ["/ai-review", "/ai-review run", "  /ai-review\t run  "]) {
    expect(isReviewTriggerCommand(body)).toBe(true)
    const result = await collectFeedback({ comments: [{ id: commentIdSchema.parse("500"), updatedAt: "2026-12-08T00:00:00Z", authorId: "7", authorLogin: "maintainer", body }], findings: [], appliedAt: "2026-12-08T00:00:00Z", readPermission: async () => { throw new Error("active trigger reached disposition authorization") } })
    expect(result).toEqual({ events: [], rejections: [] })
  }
  for (const body of ["/ai-review\nrun", "/ai-review run extra", "/ai-reviewing", "prefix /ai-review", "/ai-review\n/ai-review"]) expect(isReviewTriggerCommand(body)).toBe(false)
})
const id = findingIdSchema.parse(`${generation}-1`)
const targetId = findingIdSchema.parse(`${generation}-2`)
const snapshot = { baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeBaseSha: "a".repeat(40) }
const reference = { side: "head" as const, path: "Service.java", startLine: 1, endLine: 1, excerpt: "return null;" }
const finding = createFinding({ id, generation, snapshot, issue: {
  candidate: { id: "C-1", changeLocation: reference, citations: [reference], rootCause: "null list", trigger: "empty", consequence: "crash" },
  verification: { candidateId: "C-1", decision: "keep", evidence: [reference], reason: "unguarded caller" },
} })
const comment = (body: string, number = "1", at = "2026-12-04T00:00:00Z"): FeedbackComment => ({
  id: commentIdSchema.parse(number), updatedAt: at, body, authorId: "7", authorLogin: "author",
})

test.each(["false-positive", "expected", "accept-risk", "defer", "reopen", "duplicate-of"])("%s requires exactly one command and 1 to 240 Unicode code points", (command) => {
  const prefix = `/ai-review ${id} ${command}${command === "duplicate-of" ? ` ${targetId}` : ""}`
  expect(parseFeedback(`${prefix} ${"🦀".repeat(240)}`)).not.toBeNull()
  expect(parseFeedback(`${prefix} ${"🦀".repeat(241)}`)).toBeNull()
  expect(parseFeedback(`${prefix} `)).toBeNull()
  expect(parseFeedback(`  ${prefix} explanation  `)).not.toBeNull()
  for (const invalid of [`> ${prefix} reason`, `\`\`\`\n${prefix} reason\n\`\`\``, `${prefix} reason\nextra`, `${prefix} reason\n${prefix} again`, `${prefix} reason ${prefix} again`, `Please ${prefix} reason`]) expect(parseFeedback(invalid)).toBeNull()
})

test("only a matched actor with effective write or admin permission can produce feedback", async () => {
  for (const permission of ["write", "admin", "read", "none"] as const) {
    const result = await collectFeedback({ comments: [comment(`/ai-review ${id} defer reason`)], findings: [finding], appliedAt: "2026-12-04T00:00:00Z",
      readPermission: async () => ({ userId: "7", permission }) })
    expect(result.events.length).toBe(permission === "write" || permission === "admin" ? 1 : 0)
  }
  const mismatched = await collectFeedback({ comments: [comment(`/ai-review ${id} defer reason`)], findings: [finding], appliedAt: "2026-12-04T00:00:00Z",
    readPermission: async () => ({ userId: "8", permission: "write" }) })
  expect(mismatched.rejections).toHaveLength(1)
  await expect(collectFeedback({ comments: [comment(`/ai-review ${id} defer reason`)], findings: [finding], appliedAt: "2026-12-04T00:00:00Z",
    readPermission: async () => { throw new Error("unavailable") } })).rejects.toThrow("unavailable")
})

test("edits, deletion, repeated events and conflicting versions preserve accepted decisions", async () => {
  const closed = comment(`/ai-review ${id} accept-risk known risk`)
  const collected = await collectFeedback({ comments: [closed, closed], findings: [finding], appliedAt: "2026-12-04T00:00:00Z",
    readPermission: async () => ({ userId: "7", permission: "write" }) })
  expect(collected.events).toHaveLength(1)
  const original = { generation, rebuildReceipt: null, nextFindingNumber: 2, lastCompleteSnapshot: null, findings: [finding] }
  const state = applyFeedback({ state: original, events: collected.events })
  expect(state.findings[0]?.trackingRevision).toBe(1)
  expect(state.findings[0]?.code).toEqual(finding.code)
  expect(applyFeedback({ state, events: collected.events })).toEqual(state)
  const deleted = await collectFeedback({ comments: [], findings: state.findings, appliedAt: "2026-12-04T00:00:00Z", readPermission: async () => { throw new Error("must not read") } })
  expect(applyFeedback({ state, events: deleted.events })).toEqual(state)
  const conflict = await collectFeedback({ comments: [comment(`/ai-review ${id} reopen changed`)], findings: state.findings, appliedAt: "2026-12-04T00:00:00Z", readPermission: async () => { throw new Error("must not read") } })
  expect(conflict.events).toEqual([])
  expect(conflict.rejections[0]?.reason).toContain("Conflicting")
  const edited = await collectFeedback({ comments: [comment(`/ai-review ${id} reopen changed`, "1", "2026-12-04T00:00:01Z")], findings: state.findings,
    appliedAt: "2026-12-04T00:00:02Z", readPermission: async () => ({ userId: "7", permission: "write" }) })
  const reopened = applyFeedback({ state, events: edited.events })
  expect(reopened.findings[0]?.tracking.state).toBe("open")
  expect(reopened.findings[0]?.trackingRevision).toBe(2)
  expect(reopened.findings[0]?.feedbackCursor?.bodyDigest).toBe(hashText(edited.events[0] ? `/ai-review ${id} reopen changed` : ""))
})
