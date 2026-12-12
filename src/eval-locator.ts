import { z } from "zod"
import { relativePathSchema } from "./contracts"

export const locatorSchema = z.strictObject({
  side: z.enum(["merge-base", "head"]), path: relativePathSchema,
  startLine: z.int().positive().max(10_000_000), endLine: z.int().positive().max(10_000_000)
}).refine(v => v.endLine >= v.startLine, "invalid locator range")
export type Locator = z.infer<typeof locatorSchema>
export type LocatedItem = { id: string; locations: readonly Locator[] }
export const LOCATOR_VERSION = "hungarian-overlap-distance-v1"
const byId = (a: LocatedItem, b: LocatedItem) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
export function locatorDistance(a: Locator, b: Locator): number | null {
  if (a.side !== b.side || a.path !== b.path) return null
  return Math.max(0, a.startLine - b.endLine, b.startLine - a.endLine)
}
export function compatibleDistance(a: LocatedItem, b: LocatedItem): number | null {
  const distances = a.locations.flatMap(x => b.locations.flatMap(y => {
    const distance = locatorDistance(x, y)
    return distance === null ? [] : [distance]
  }))
  return distances.length ? Math.min(...distances) : null
}

// Rectangular Hungarian assignment. Dummy columns make missing edges explicit.
// The unmatched penalty exceeds every possible sum of admitted edge distances.
export function matchLocators(input: { roots: readonly LocatedItem[]; cards: readonly LocatedItem[]; tolerance: number }) {
  const tolerance = z.int().min(0).max(10_000).parse(input.tolerance)
  const roots = [...input.roots].sort(byId), cards = [...input.cards].sort(byId)
  for (const items of [roots, cards]) {
    if (items.length > 512 || new Set(items.map(v => v.id)).size !== items.length)
      throw new Error("locator assignment requires at most 512 distinct identities per side")
    for (const item of items) for (const location of item.locations) locatorSchema.parse(location)
  }
  if (!cards.length) return []
  const n = cards.length, m = roots.length + n, penalty = (n + 1) * (tolerance + 1)
  const distances = cards.map(card => roots.map(root => compatibleDistance(card, root)))
  const cost = (i: number, j: number) => {
    if (j >= roots.length) return penalty
    const distance = distances[i]![j]
    return distance !== null && distance !== undefined && distance <= tolerance ? distance : penalty * (n + 1)
  }
  const u = Array<number>(n + 1).fill(0), v = Array<number>(m + 1).fill(0)
  const p = Array<number>(m + 1).fill(0), way = Array<number>(m + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    p[0] = i
    let j0 = 0
    const min = Array<number>(m + 1).fill(Infinity), used = Array<boolean>(m + 1).fill(false)
    do {
      used[j0] = true
      const i0 = p[j0]!
      let delta = Infinity, j1 = 0
      for (let j = 1; j <= m; j++) if (!used[j]) {
        const current = cost(i0 - 1, j - 1) - u[i0]! - v[j]!
        if (current < min[j]!) { min[j] = current; way[j] = j0 }
        if (min[j]! < delta) { delta = min[j]!; j1 = j }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) { u[p[j]!] = u[p[j]!]! + delta; v[j] = v[j]! - delta }
        else min[j] = min[j]! - delta
      }
      j0 = j1
    } while (p[j0] !== 0)
    do { const j1 = way[j0]!; p[j0] = p[j1]!; j0 = j1 } while (j0 !== 0)
  }
  const matches: { cardId: string; rootId: string; distance: number }[] = []
  for (let j = 1; j <= roots.length; j++) {
    if (!p[j]) continue
    const distance = distances[p[j]! - 1]![j - 1]
    if (distance !== null && distance !== undefined && distance <= tolerance)
      matches.push({ cardId: cards[p[j]! - 1]!.id, rootId: roots[j - 1]!.id, distance })
  }
  return matches.sort((a, b) => a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0)
}
