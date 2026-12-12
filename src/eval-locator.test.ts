import { expect, test } from "bun:test"
import { locatorDistance, matchLocators, matchDisplayedLocators, attributeSuppressedLocators, suppressionStages, type LocatedItem } from "./eval-locator"

const located = (id: string, startLine: number, endLine = startLine): LocatedItem => ({
  id, locations: [{ side: "head", path: "src/example.py", startLine, endLine }]
})

test("strict overlap and tolerant distance remain separate and require the fixed side and path", () => {
  const a = located("a", 10, 12).locations[0]!
  expect(locatorDistance(a, located("b", 12, 14).locations[0]!)).toBe(0)
  expect(locatorDistance(a, located("b", 14).locations[0]!)).toBe(2)
  expect(locatorDistance(a, { ...a, side: "merge-base" })).toBeNull()
  expect(locatorDistance(a, { ...a, path: "src/other.py" })).toBeNull()
  expect(matchLocators({ roots: [located("r", 10)], cards: [located("c", 11)], tolerance: 0 })).toEqual([])
  expect(matchLocators({ roots: [located("r", 10)], cards: [located("c", 11)], tolerance: 1 })).toEqual([{ cardId: "c", rootId: "r", distance: 1 }])
})

test("Hungarian assignment maximizes cardinality before total distance", () => {
  expect(matchLocators({ roots: [located("r1", 10), located("r2", 11)], cards: [located("c1", 10), located("c2", 9)], tolerance: 1 })).toEqual([
    { cardId: "c1", rootId: "r2", distance: 1 }, { cardId: "c2", rootId: "r1", distance: 1 }
  ])
  expect(matchLocators({ roots: [located("r1", 10), located("r2", 14)], cards: [located("c1", 11), located("c2", 13)], tolerance: 4 })).toEqual([
    { cardId: "c1", rootId: "r1", distance: 1 }, { cardId: "c2", rootId: "r2", distance: 1 }
  ])
})

test("canonical identities break equal-cost ties independently of schedule or input order", () => {
  const roots = [located("r1", 10), located("r2", 10)], cards = [located("c1", 10), located("c2", 10), located("c3", 10)]
  const matches = matchLocators({ roots, cards, tolerance: 0 })
  expect(matches).toHaveLength(2)
  expect(new Set(matches.map(m => m.rootId)).size).toBe(2)
  expect(new Set(matches.map(m => m.cardId)).size).toBe(2)
  expect(matchLocators({ roots: [...roots].reverse(), cards: [...cards].reverse(), tolerance: 0 })).toEqual(matches)
})

test("unresolved locators have no edges and split cards cannot increase root credit", () => {
  const roots = [located("resolved", 10, 14), { id: "unresolved", locations: [] }]
  expect(matchLocators({ roots, cards: [located("c1", 10, 11), located("c2", 12, 14)], tolerance: 0 })).toHaveLength(1)
  expect(matchLocators({ roots, cards: [], tolerance: 0 })).toEqual([])
  expect(() => matchLocators({ roots: [located("r", 1), located("r", 2)], cards: [], tolerance: 0 })).toThrow("distinct")
})

test("assignment matches an exhaustive cardinality-distance reference on small adversarial graphs", () => {
  for (const ends of [[1, 2, 3], [2, 2, 4], [4, 1, 2]]) {
    const roots = ends.map((line, i) => located(`r${i}`, line)), cards = [located("c0", 1), located("c1", 3), located("c2", 5)]
    const objectives: { hits: number; distance: number }[] = []
    const enumerate = (index: number, used: Set<string>, hits: number, distance: number) => {
      if (index === cards.length) { objectives.push({ hits, distance }); return }
      enumerate(index + 1, used, hits, distance)
      for (const root of roots) {
        const d = locatorDistance(root.locations[0]!, cards[index]!.locations[0]!)
        if (!used.has(root.id) && d !== null && d <= 2) enumerate(index + 1, new Set([...used, root.id]), hits + 1, distance + d)
      }
    }
    enumerate(0, new Set(), 0, 0)
    objectives.sort((a,b) => b.hits - a.hits || a.distance - b.distance)
    const matches = matchLocators({ roots, cards, tolerance: 2 })
    expect({ hits: matches.length, distance: matches.reduce((n,m) => n + m.distance, 0) }).toEqual(objectives[0]!)
  }
})

test("displayed assignment is invariant to every suppression stage and order", () => {
  const fixtures = [
    { roots: [located("r1", 10), located("r2", 12)], displayed: [located("c_disp2", 10), located("c_disp1", 11)], suppressed: located("c_rej", 12), tolerance: 1 },
    { roots: [located("r1", 10, 11), located("r2", 11, 12)], displayed: [located("b_only", 10), located("c_wide", 11)], suppressed: located("a_rej", 12), tolerance: 0 }
  ]
  for (const fixture of fixtures) {
    const expected = matchDisplayedLocators(fixture)
    expect(expected.matches).toHaveLength(2)
    expect(expected.duplicates).toEqual([])
    expect(expected.falsePositiveIds).toEqual([])
    for (const stage of suppressionStages) for (const reverse of [false, true]) for (const extra of [false, true]) {
      const roots = reverse ? [...fixture.roots].reverse() : fixture.roots
      const displayed = reverse ? [...fixture.displayed].reverse() : fixture.displayed
      const assignment = matchDisplayedLocators({ roots, displayed, tolerance: fixture.tolerance })
      const suppressed = [{ ...fixture.suppressed, stage }, ...(extra ? [{ ...located("extra", 10, 12), stage }] : [])]
      const diagnostics = attributeSuppressedLocators({ roots, displayedAssignment: assignment, suppressed, tolerance: fixture.tolerance })
      expect(JSON.stringify(assignment)).toBe(JSON.stringify(expected))
      expect(diagnostics.matches).toEqual([])
    }
    expect(attributeSuppressedLocators({ ...fixture, displayedAssignment: expected, suppressed: [] }).matches).toEqual([])
  }
  expect(matchDisplayedLocators({ ...fixtures[0]!, tolerance: 0 }).matches).toHaveLength(1)
})

test("suppression attribution freezes stage witnesses and exposes unknown verification alternatives", () => {
  const roots = [located("r1", 10), located("r2", 12)]
  const displayedAssignment = matchDisplayedLocators({ roots, displayed: [], tolerance: 0 })
  const result = attributeSuppressedLocators({ roots, displayedAssignment, tolerance: 0, suppressed: [
    { ...located("unknown", 10, 12), stage: "verification-unknown" },
    { ...located("reject", 12), stage: "verification-reject" }
  ] })
  expect(result.matches).toEqual([
    { cardId: "unknown", rootId: "r1", distance: 0, stage: "verification-unknown" },
    { cardId: "reject", rootId: "r2", distance: 0, stage: "verification-reject" }
  ])
  expect(result.ambiguousVerificationEdges).toEqual([{ cardId: "unknown", rootId: "r2", distance: 0, stage: "verification-unknown" }])
})

test("small displayed and suppressed populations vary independently without changing displayed credit", () => {
  for (let r1 = 1; r1 <= 3; r1++) for (let r2 = 1; r2 <= 3; r2++)
    for (let d1 = 1; d1 <= 3; d1++) for (let d2 = 1; d2 <= 3; d2++) for (const tolerance of [0, 1]) {
      const roots = [located("r1", r1), located("r2", r2)], displayed = [located("d1", d1), located("d2", d2)]
      const expected = matchDisplayedLocators({ roots, displayed, tolerance })
      for (let s1 = 1; s1 <= 3; s1++) for (let s2 = 1; s2 <= 3; s2++) for (const stage of suppressionStages) {
        attributeSuppressedLocators({ roots, displayedAssignment: expected, tolerance, suppressed: [{ ...located("s1", s1), stage }, { ...located("s2", s2), stage }] })
        expect(matchDisplayedLocators({ roots, displayed, tolerance })).toEqual(expected)
      }
    }
})
