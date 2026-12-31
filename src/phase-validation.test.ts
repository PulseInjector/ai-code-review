import { expect, test } from "bun:test"
import { citedSourceFileBytes, checkCitationSourceBytes, uniqueCitationSources } from "./phase-validation"

test("publication counts source bytes once per commit and path at exact boundaries", () => {
  const snapshot = { headSha: "a".repeat(40), mergeBaseSha: "b".repeat(40) }
  const head = { side: "head", path: "src/code.ts", bytes: citedSourceFileBytes } as const
  const base = { ...head, side: "merge-base" } as const
  expect(uniqueCitationSources([head, base, head], snapshot)).toEqual([head, base])
  expect(uniqueCitationSources([head, base], { ...snapshot, mergeBaseSha: snapshot.headSha })).toHaveLength(1)
  expect(() => checkCitationSourceBytes([head, base, head], snapshot)).not.toThrow()
  expect(() => checkCitationSourceBytes([head, { ...base, bytes: citedSourceFileBytes + 1 }], snapshot)).toThrow(/per-file/)
  expect(() => checkCitationSourceBytes([head, base, { ...head, path: "src/extra.ts", bytes: 1 }], snapshot)).toThrow(/aggregate/)
})
