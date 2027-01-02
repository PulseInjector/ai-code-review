import { expect, test } from "bun:test"
import { aggregateDiagnostics, median, p90, summarize } from "./eval-trace"
import { vector } from "./fixtures/eval"

test("diagnostic quantiles ignore explicit missing values", () => {
  expect(median([3, 1, 2])).toBe(2)
  expect(p90([1, 2, 3, 4])).toBe(4)
  expect(summarize([1, null, 3])).toEqual({ count: 2, missing: 1, sum: 4, median: 2, p90: 3 })
})

test("diagnostics retain scheduled failures, checked empty output, and attempt-level timings", () => {
  const v = vector(), base = v.observation(0)
  const one = v.observation(0, { status: "partial", diagnostics: { ...base.diagnostics, repoFileCount: 10, discoverySubmissionState: "empty" },
    traces: [{ sessionId: "s", requestSequence: 1, logicalCall: 1, attempt: 1, firstDecodedEventMs: 4, doneMs: 8, streamEofMs: 9, termination: "done" },
      { sessionId: "s", requestSequence: 2, logicalCall: 2, attempt: 1, firstDecodedEventMs: null, doneMs: null, streamEofMs: null, termination: "transport-error" }],
  })
  const result = aggregateDiagnostics([one, undefined])
  expect(result.repoFileCount).toMatchObject({ count: 1, missing: 1, sum: 10 })
  expect(result.firstDecodedEventMs).toMatchObject({ count: 1, missing: 1, sum: 4 })
  expect(result.streamTerminations).toMatchObject({ done: 1, "transport-error": 1 })
  expect(result.discoverySubmissionState).toEqual({ empty: 1, nonempty: 0, failed: 1 })
  expect(result.strictCompletionRate).toBe(0)
})
