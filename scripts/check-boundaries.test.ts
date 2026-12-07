import { expect, test } from "bun:test"
import { checkBoundaries, checkSourceBoundary } from "./check-boundaries"

test.each([
  'import { executeReview } from "./review-engine"',
  'import type { CandidateObservation } from "./review-engine"',
  'export * from "./review-engine"',
  'await import("./review-engine.ts")',
  'await import("./review-engine.js")',
  `await import(${JSON.stringify(`${import.meta.dir}/../src/review-engine.ts`)})`,
  'await import("file:///somewhere/review-engine.ts")',
  'require("./review-engine")',
  'await import("./" + name)',
  'await import(name)',
  'await import(`./${name}`)',
  'import "../evals/labels/dev/dev-null.json"',
  'import { computeMetrics } from "./eval-metrics"',
  'import { createJavaEvalRepository } from "./fixtures/java-eval"',
  'import { readHistory } from "./local-store"',
])("production rejects forbidden import: %s", (source) => {
  expect(checkSourceBoundary("src/publish.ts", source).length).toBeGreaterThan(0)
})
test("the engine import allowlist is exact and the real source graph passes", async () => {
  expect(checkSourceBoundary("src/review.ts", 'import { executeReview } from "./review-engine"')).toEqual([])
  expect(checkSourceBoundary("src/eval.ts", 'import { executeReview } from "./review-engine"')).toEqual([])
  expect(await checkBoundaries()).toEqual([])
})
