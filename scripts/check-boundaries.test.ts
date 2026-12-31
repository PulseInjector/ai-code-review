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
  'import { sealInternalEvaluation } from "./eval-internal"',
  'import { observationSchema } from "./eval-contracts"',
  'import "./eval-external"',
  'import "./eval-locator"',
  'import "./eval-follow-up"',
  'import "./eval-acceptance"',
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


test("pure evaluation modules reject controller and filesystem dependencies",()=>{
 for(const source of ['import "./eval-acceptance"','import "./eval-internal"','import "./local-store"','import "node:fs"','import "node:fs/promises"','Date.now()','fetch("https://example.invalid")']) expect(checkSourceBoundary("src/eval-metrics.ts",source).length).toBeGreaterThan(0)
 for(const path of ["src/eval-internal.ts","src/eval-external.ts","src/eval-follow-up.ts"])expect(checkSourceBoundary(path,'import "./local-store"').length).toBeGreaterThan(0)
})

test("source pins are evaluator-owned and pure", () => {
  expect(checkSourceBoundary("src/review.ts", 'import "./eval-external-pins"').length).toBeGreaterThan(0)
  for (const source of ['import "node:fs/promises"', 'import "./eval-external"', 'import "./local-store"', 'Date.now()', 'fetch("https://example.invalid")', 'Bun.file("x")', 'process.env', 'performance.now()']) expect(checkSourceBoundary("src/eval-external-pins.ts", source).length).toBeGreaterThan(0)
})


test("the diagnostic projection rejects clocks, ambient state and I/O", () => {
  for (const source of ["Date.now()", "performance.now()", "Bun.file(path)", "process.env", "fetch(url)", 'import "node:fs/promises"', 'import "http"']) {
    expect(checkSourceBoundary("src/eval-trace.ts", source)).not.toHaveLength(0)
  }
  expect(checkSourceBoundary("src/review.ts", 'import "./eval-trace"')).not.toHaveLength(0)
})
