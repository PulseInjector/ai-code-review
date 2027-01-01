import { expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { vector } from "./fixtures/eval"
import { knownUsage } from "./fixtures/usage"
import { hashJson } from "./canonical-json"
import { sealInternalEvaluation, acceptanceExposure } from "./eval-internal"
import {
  computeMetrics,
  bounds,
  seeded,
  mdePreflight,
  compareMetrics,
  rational,
  applicable,
  compareRational,
  exactSignFlip,
  sealEvaluation
} from "./eval-metrics"
import { hashProductSources, hashEvaluationRegistry } from "./product-identity"
import {
  type SealedEvaluation,
  type Occurrence,
  type NormalizedEvaluationCase,
  evalConfigSchema,
  frozenBatchSchema,
  observationSchema,
  comparisonReportSchema,
  metricReportSchema
} from "./eval-contracts"

function fixture() {
  const v = vector()
  v.batch.schedule = v.batch.schedule.slice(0, 4)
  const observations = v.batch.schedule.map((_, i) => v.observation(i))
  return sealInternalEvaluation({ batch: v.batch, observations, judgements: observations.map((o) => v.judge(o)) })
}
function reseal(s: SealedEvaluation, mutate: (s: SealedEvaluation) => void = () => {}) {
  const d = structuredClone(s)
  mutate(d)
  d.batch.configDigest = hashJson(d.batch.config)
  d.batch.provenance.registeredConfigs = [d.batch.configDigest]
  for (const c of d.cases) for (const a of c.attempts) a.supportedTasks = c.supportedTasks
  d.batch.cases = d.cases.map(c => ({caseId:c.caseId,familyId:c.familyId,leakageGroup:c.leakageGroup,caseKind:c.caseKind,roots:c.roots,baseSha:c.snapshot.baseSha,headSha:c.snapshot.headSha,followUps:[]}))
  d.batch.schedule = d.cases.flatMap(c => c.attempts.map(a => ({observationId:a.observationId,caseId:c.caseId,repeat:a.repeat,arm:a.arm,tasks:a.supportedTasks})))
  const { inputsDigest: _digest, ...body } = d
  return sealEvaluation(body)
}
function candidate(s = fixture(), mutate: (s: SealedEvaluation) => void = () => {}) {
  return reseal(s, (d) => {
    d.batch.provenance.programDigest = hashJson("new code")
    const ids = new Map<string, string>()
    for (const c of d.cases)
      for (const a of c.attempts)
        if (a.receipt) {
          const id = a.receipt.physicalRunId
          if (!ids.has(id)) ids.set(id, crypto.randomUUID())
          a.receipt.physicalRunId = ids.get(id)!
        }
    mutate(d)
  })
}
const root = (s: SealedEvaluation) => s.cases[0]!.roots[0]!
const attempt = (s: SealedEvaluation) => s.cases[0]!.attempts[0]!
const occurrence = (s: SealedEvaluation) => attempt(s).occurrences[0]!
const q = (s: SealedEvaluation) => computeMetrics(s).endToEnd
function noCards(s: SealedEvaluation) {
  for (const c of s.cases) for (const a of c.attempts) a.occurrences = []
}
function cleanCase(s: SealedEvaluation) {
  const c = structuredClone(s.cases[0]!)
  c.caseId = "clean"
  c.familyId = "clean-family"
  c.caseKind = "clean"
  c.roots = []
  c.attempts.forEach((a, i) => {
    a.observationId = hashJson(`clean-${i}`)
    a.occurrences = []
    if (a.receipt) a.receipt.physicalRunId = crypto.randomUUID()
  })
  s.cases.push(c)
  return c
}
function pendingCard(s: SealedEvaluation, kind: "pending" | "undecidable" = "pending"): Occurrence {
  return {
    ...occurrence(s),
    id: "pending",
    disposition: kind === "pending" ? { kind, reason: "awaiting independent judgment" } : { kind }
  }
}
function priced(s: SealedEvaluation) {
  s.batch.prices.entries = [
    {
      providerId: "local",
      modelId: "model",
      endpoint: "http://localhost/v1",
      effectiveDate: "2026-01-01",
      currency: "USD",
      microUsdPerMillion: { uncachedInput: 2, cacheRead: 3, cacheWrite: 5, visibleOutput: 7, reasoningOutput: 11 },
      basis: "preregistered exact test prices"
    }
  ]
}
const matrix: Record<string, () => void | Promise<void>> = {
  A1: () => {
    const a = fixture(),
      b = candidate(a)
    expect(() => compareMetrics(a, { ...b, inputsDigest: hashJson("fabricated") })).toThrow("inputs-digest-mismatch")
    expect(() => computeMetrics({ ...a, cases: [] })).toThrow()
    expect(computeMetrics(a).version).toBe("metrics-v4")
  },
  A2: () => {
    const a = fixture()
    expect(() =>
      reseal(a, (s) => {
        s.cases[0]!.attempts[1]!.receipt!.physicalRunId = attempt(s).receipt!.physicalRunId
        s.cases[0]!.attempts[1]!.receipt!.physicalUsage = knownUsage(999, 0)
      })
    ).toThrow("physical-usage-conflict")
  },
  A3: () => {
    const a = reseal(fixture(), (s) => {
      const b = structuredClone(attempt(s))
      b.observationId = hashJson("paired")
      b.arm = "paired-b"
      s.cases[0]!.attempts = [attempt(s), b]
    })
    const m = computeMetrics(a)
    expect(m.tokens.physicalRuns).toBe(1)
    expect(m.tokens.logicalObservations).toBe(2)
    expect(compareMetrics(a, candidate(a)).reasonCodes).toContain("arm-selection-required")
  },
  A4: () => expect(compareMetrics(fixture(), fixture()).verdict).toBe("reproducibility-check"),
  A5: () => {
    const a = fixture()
    for (const key of ["registryDigest", "truthDigest", "matcherVersion", "suite", "evidenceClass"]) {
      const b = candidate(a, (s) => {
        if (key === "registryDigest") s.batch.provenance.registryDigest = hashJson("other")
        if (key === "truthDigest") s.batch.truthDigest = hashJson("other")
        if (key === "matcherVersion") s.batch.matcherVersion = "other"
        if (key === "suite") s.batch.suite = "acceptance"
        if (key === "evidenceClass") {
          s.batch.evidenceClass = "automated-locator-proxy"
          s.cases.forEach((c) => {c.evidenceClass = "automated-locator-proxy";c.attempts.forEach(a=>a.occurrences.forEach(o=>{o.tolerantDisposition=o.disposition}))})
        }
      })
      expect(compareMetrics(a, b).verdict).toBe("not-comparable")
    }
    expect(
      compareMetrics(
        a,
        candidate(a, (s) => {
          s.batch.provenance.promptDigests.discovery = hashJson("other")
          s.batch.provenance.registeredVariants["discovery-prompt"].push(hashJson("other"))
        })
      ).verdict
    ).toBe("not-comparable")
  },
  A6: async () => {
    const dir = await mkdtemp(join(tmpdir(), "s7-identity-"))
    try {
      await mkdir(join(dir, "src"))
      await mkdir(join(dir, "evals"))
      await mkdir(join(dir, "fixtures/java-eval"), { recursive: true })
      await mkdir(join(dir, "fixtures/service-context"))
      for (const p of ["package.json", "bun.lock", "scripts/check-boundaries.ts", "review.config.json", "scripts/pack-service-context.ts"]) {
        await mkdir(join(dir, p, ".."), { recursive: true })
        await writeFile(join(dir, p), "baseline")
      }
      await writeFile(join(dir, "src/product.ts"), "export const value=1")
      await writeFile(join(dir, "src/eval-metrics.ts"), "evaluator")
      const product = await hashProductSources(undefined, join(dir, "src")),
        registry = await hashEvaluationRegistry(undefined, dir)
      await writeFile(join(dir,"src/a.test.ts"),"unit test")
      await writeFile(join(dir,"evals/prices.json"),"dated prices")
      await mkdir(join(dir,"evals/labels/acceptance"),{recursive:true})
      await writeFile(join(dir,"evals/labels/acceptance/secret.json"),"unopened holdout")
      expect(await hashEvaluationRegistry(undefined,dir)).toBe(registry)
      await rm(join(dir,"evals/labels/acceptance"),{recursive:true})
      expect(await hashEvaluationRegistry(undefined,dir)).toBe(registry)
      await writeFile(join(dir, "src/eval-external-pins.ts"), "reviewed pins")
      expect(await hashProductSources(undefined, join(dir, "src"))).toBe(product)
      expect(await hashEvaluationRegistry(undefined, dir)).not.toBe(registry)
      await rm(join(dir, "src/eval-external-pins.ts"))
      expect(await hashEvaluationRegistry(undefined, dir)).toBe(registry)
      for (const path of ["review.config.json", "scripts/pack-service-context.ts"]) {
        await writeFile(join(dir, path), "changed")
        expect(await hashEvaluationRegistry(undefined, dir)).not.toBe(registry)
        await writeFile(join(dir, path), "baseline")
        expect(await hashEvaluationRegistry(undefined, dir)).toBe(registry)
      }
      await writeFile(join(dir, "src/eval-metrics.ts"), "new evaluator")
      await writeFile(join(dir, "src/a.test.ts"), "test change")
      expect(await hashProductSources(undefined, join(dir, "src"))).toBe(product)
      expect(await hashEvaluationRegistry(undefined, dir)).not.toBe(registry)
      await writeFile(join(dir, "src/product.ts"), "export const value=2")
      expect(await hashProductSources(undefined, join(dir, "src"))).not.toBe(product)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  A7: () => {
    const a = reseal(fixture(), (s) => {
      const b = structuredClone(attempt(s))
      b.observationId = hashJson("another-arm")
      b.arm = "paired-b"
      s.cases[0]!.attempts.push(b)
    })
    expect(compareMetrics(a, candidate(a)).verdict).toBe("not-comparable")
    const selected = reseal(a, (s) => (s.arm = "standard"))
    expect(compareMetrics(selected, candidate(selected)).verdict).toBe("keep-baseline")
  },
  A8: () => {
    const digest = hashJson("observed"),
      fresh = hashJson("new holdout")
    expect(acceptanceExposure([{ kind: "acceptance-observed", truthDigest: digest }], fresh, [])).toBe(
      "first-observation"
    )
    expect(acceptanceExposure([{ kind: "acceptance-observed", truthDigest: digest }], digest, [])).toBe(
      "previously-observed"
    )
    expect(acceptanceExposure([], digest, [digest])).toBe("previously-observed")
  },
  B1: () => {
    const s = reseal(fixture(), (d) => {
      d.cases[0]!.attempts = [attempt(d)]
      attempt(d).occurrences = Array.from({ length: 5 }, (_, i) => ({ ...occurrence(d), id: `C-${i}` }))
    })
    expect(q(s).ledger.displayed).toBe(5)
    expect(q(s).groundedValidity).toEqual(applicable(rational(1, 5)))
  },
  B2: () => {
    const s = reseal(fixture(), (d) => {
      d.cases[0]!.attempts = [attempt(d)]
      const o = occurrence(d)
      attempt(d).occurrences = [
        o,
        { ...o, id: "dup" },
        { ...o, id: "novel", disposition: { kind: "novel", rootId: "new" } },
        { ...o, id: "fp", disposition: { kind: "false-positive" } },
        pendingCard(d, "undecidable"),
        { ...pendingCard(d), id: "pending2" }
      ]
    })
    expect(q(s).ledger).toMatchObject({
      displayed: 6,
      confirmed_known: 1,
      confirmed_novel: 1,
      duplicate_of_credited_root: 1,
      false_positive: 1,
      undecidable: 1,
      pending: 1
    })
    expect(q(s).groundedValidity).toEqual(applicable(rational(1, 3)))
  },
  B3: () => {
    const a = reseal(fixture(), (s) => (root(s).severity = "critical")),
      b = candidate(a, noCards)
    expect(q(b).groundedValidity).toEqual({ kind: "unavailable", reason: "no-claims" })
    expect(compareMetrics(a, b).verdict).toBe("keep-baseline")
  },
  B4: () => expect(q(fixture()).cleanQuietRate).toEqual({ kind: "not-applicable", reason: "no-clean-cases" }),
  B5: () => {
    const s = reseal(fixture(), (d) => {
      d.cases[0]!.caseKind = "unlabeled"
      d.cases[0]!.roots = []
      noCards(d)
    })
    expect(q(s).cleanQuietRate.kind).toBe("not-applicable")
  },
  B6: () => {
    const a = reseal(fixture(), (s) => {
      const c = cleanCase(s)
      c.attempts[0]!.occurrences = [{ ...occurrence(s), disposition: { kind: "novel", rootId: "new-on-clean" } }]
    })
    expect(q(a).cleanQuietRate).toEqual({ kind: "unavailable", reason: "clean-truth-invalidated" })
    expect(compareMetrics(a, candidate(a)).reasonCodes).toEqual(["clean-truth-invalidated"])
  },
  B7: () => {
    const a = reseal(fixture(), (s) => {
      s.cases[0]!.supportedTasks.push("recheck")
      attempt(s).rechecks = [
        { taskId: hashJson(1), actual: "persists", predicted: "unknown-model", provenance: hashJson(1) },
        { taskId: hashJson(2), actual: "addressed", predicted: "unknown-not-run", provenance: hashJson(2) }
      ]
    })
    expect(q(a).recheckBalancedAccuracy).toEqual(applicable(rational(0)))
    expect(q(a).recheck.unknownShare).toEqual(applicable(rational(1)))
    const b = candidate(a, (s) => (attempt(s).rechecks[0]!.predicted = "addressed"))
    expect(q(b).recheck.falseAddressedRate).toEqual(applicable(rational(1)))
  },
  B8: () => {
    const a = reseal(fixture(), (s) => {
      root(s).severity = "critical"
      cleanCase(s)
    })
    const b = candidate(a, (s) => {
      const p = pendingCard(fixture())
      s.cases.find((c) => c.caseKind === "defect")!.attempts.forEach((a) => (a.occurrences = []))
      s.cases.find((c) => c.caseKind === "clean")!.attempts[0]!.occurrences = [p]
    })
    expect(compareMetrics(a, b).verdict).toBe("keep-baseline")
  },
  C1: () => {
    const a = fixture(),
      b = candidate(a)
    const permute = (s: SealedEvaluation) =>
      reseal(s, (d) => {
        d.cases.reverse()
        for (const c of d.cases) {
          c.attempts.reverse()
          c.attempts.forEach((a, i) => (a.repeat = 100 + i))
        }
      })
    expect(q(permute(a)).capture).toEqual(q(a).capture)
    expect(compareMetrics(permute(a), permute(b)).verdict).toBe(compareMetrics(a, b).verdict)
  },
  C2: () => {
    const a = reseal(fixture(), (s) => {
        s.cases[0]!.attempts[0]!.occurrences = []
        s.cases[0]!.attempts[1]!.occurrences = []
      }),
      b = candidate(a, (s) => {
        ;[s.cases[0]!.attempts[0]!.occurrences, s.cases[0]!.attempts[2]!.occurrences] = [
          s.cases[0]!.attempts[2]!.occurrences,
          s.cases[0]!.attempts[0]!.occurrences
        ]
      })
    expect(compareMetrics(a, b).changedRoots).toEqual([])
  },
  C3: () => {
    const s = reseal(fixture(), (d) => {
      const second = structuredClone(d.cases[0]!)
      second.caseId = "second"
      second.familyId = "second-family"
      second.attempts.forEach((a, i) => {
        a.observationId = hashJson(`s${i}`)
        a.occurrences = []
        a.receipt!.physicalRunId = crypto.randomUUID()
      })
      d.cases.push(second)
      d.cases[0]!.roots = Array.from({ length: 10 }, (_, i) => ({ ...root(d), rootId: `r${i}` }))
      for (const a of d.cases[0]!.attempts)
        a.occurrences = d.cases[0]!.roots.map((r) => ({
          ...a.occurrences[0]!,
          id: r.rootId,
          disposition: { kind: "known", rootId: r.rootId }
        }))
    })
    expect(q(s).capture).toEqual(applicable(rational(1, 2)))
  },
  C4: () => {
    const s = reseal(fixture(), (d) => {
      d.cases[0]!.attempts = [attempt(d)]
      const o = occurrence(d)
      attempt(d).occurrences = [
        { ...o, id: "reject", displayed: false, stage: "verification-reject" },
        { ...o, id: "unknown", displayed: false, stage: "verification-unknown" }
      ]
    })
    expect(q(s).rootLosses[0]?.reason).toBe("verification-unknown")
    const captured = reseal(s, (d) =>
      attempt(d).occurrences.push({ ...occurrence(d), id: "capture", displayed: true, stage: "displayed" })
    )
    expect(q(captured).rootLosses[0]?.reason).toBeNull()
  },
  C5: () => {
    for (const [n, expected] of [
      [9, -1],
      [10, 0],
      [11, 1]
    ])
      expect(compareRational(rational(n!, 100), rational(1, 10))).toBe(expected)
    expect(compareRational(rational(9007199254740993n, 90071992547409930n), rational(1, 10))).toBe(0)
    const full = reseal(fixture(), (s) => {
      const c = s.cases[0]!,
        extra = { ...root(s), rootId: "second" }
      c.roots.push(extra)
      for (const a of c.attempts)
        a.occurrences.push({ ...a.occurrences[0]!, id: "second", disposition: { kind: "known", rootId: extra.rootId } })
    })
    const half = reseal(full, (s) => s.cases[0]!.attempts.forEach((a) => (a.occurrences = a.occurrences.slice(0, 1))))
    for (const [n, passes] of [
      [49, false],
      [50, true],
      [51, true]
    ] as const) {
      const a = reseal(full, (s) => (s.batch.config.rules.margins.highRecall = rational(n, 100))),
        b = candidate(a, (s) => s.cases[0]!.attempts.forEach((a) => (a.occurrences = a.occurrences.slice(0, 1))))
      expect(compareMetrics(a, b).gates.find((g) => g.code === "highRecall-non-inferiority")?.passed).toBe(passes)
    }
    for (const [n, verdict] of [
      [49, "promote"],
      [50, "keep-baseline"],
      [51, "keep-baseline"]
    ] as const) {
      const a = reseal(half, (s) => (s.batch.config.rules.deltaMin = rational(n, 100))),
        b = candidate(a, (s) =>
          s.cases[0]!.attempts.forEach(
            (a, i) => (a.occurrences = structuredClone(full.cases[0]!.attempts[i]!.occurrences))
          )
        )
      expect(compareMetrics(a, b).verdict).toBe(verdict)
    }
  },
  C6: () => {
    const all = fixture()
    expect(q(all).pass["1"]).toEqual(applicable(rational(1)))
    expect(q(all).pass["3"]).toEqual(applicable(rational(1)))
    expect(q(all).pass.n).toEqual(applicable(rational(1)))
    const mixed = reseal(all, (s) => (attempt(s).occurrences = []))
    expect(q(mixed).pass["1"]).toEqual(applicable(rational(3, 4)))
    expect(q(mixed).pass["3"]).toEqual(applicable(rational(1, 4)))
    expect(q(mixed).pass.n).toEqual(applicable(rational(0)))
    expect(q(reseal(all, (s) => (s.cases[0]!.attempts = s.cases[0]!.attempts.slice(0, 2)))).pass["3"]).toEqual({
      kind: "not-applicable",
      reason: "insufficient-repeats"
    })
  },
  C7: () => {
    const a = reseal(fixture(), priced),
      b = candidate(a, (s) => {
        for (const c of s.cases)
          for (const a of c.attempts) {
            a.receipt!.physicalUsage = knownUsage(1, 1)
            a.receipt!.logicalUsage = knownUsage(1, 1)
          }
      })
    expect(compareMetrics(a, b)).toMatchObject({ verdict: "promote", promotionTier: "provisional" })
  },
  C8: () => {
    const a = reseal(fixture(), (s) => (root(s).severity = "critical")),
      b = candidate(a, (s) => {
        const p = pendingCard(s)
        s.cases[0]!.attempts.forEach((a) => (a.occurrences = [p]))
      })
    expect(compareMetrics(a, b).verdict).toBe("inconclusive")
    const u = candidate(a, (s) => {
      const p = pendingCard(s, "undecidable")
      s.cases[0]!.attempts.forEach((a) => (a.occurrences = [p]))
    })
    expect(compareMetrics(a, u).verdict).toBe("inconclusive")
  },
  C9: () => {
    const a = reseal(fixture(), (s) => {
        root(s).severity = "critical"
        const second = structuredClone(s.cases[0]!)
        second.caseId = "other"
        second.attempts.forEach((a, i) => {
          a.observationId = hashJson(`other${i}`)
          a.receipt!.physicalRunId = crypto.randomUUID()
          a.occurrences = []
        })
        s.cases.push(second)
      }),
      b = candidate(a, (s) => {
        const cards = structuredClone(attempt(s).occurrences)
        s.cases[0]!.attempts.forEach((a) => (a.occurrences = []))
        s.cases[1]!.attempts.forEach((a) => (a.occurrences = cards))
      })
    expect(compareMetrics(a, b).verdict).toBe("keep-baseline")
  },
  C10: () => {
    const a = reseal(fixture(), priced),
      b = candidate(a, (s) => {
        s.cases[0]!.attempts.forEach((a, i) => {
          a.receipt!.wallMs = i === 3 ? 200 : 50
          a.receipt!.physicalUsage = knownUsage(1, 0)
          a.receipt!.logicalUsage = knownUsage(1, 0)
        })
      })
    expect(compareMetrics(a, b).verdict).toBe("keep-baseline")
  },
  D1: () => {
    for (const state of ["missing", "failed", "skipped", "partial", "budget-truncated"] as const) {
      const s = reseal(fixture(), (d) => {
        attempt(d).execution = state
        attempt(d).occurrences = []
        if (state === "missing") attempt(d).receipt = null
      })
      expect(q(s).capture).toEqual(applicable(rational(3, 4)))
      expect(computeMetrics(s).perProtocol.capture).toEqual(applicable(rational(1)))
      expect(computeMetrics(s).completionRate).toEqual(applicable(rational(3, 4)))
    }
  },
  D2: () => {
    const s = reseal(fixture(), (d) => {
      d.cases[0]!.attempts = d.cases[0]!.attempts.slice(0, 2)
      d.cases[0]!.attempts.forEach((a, i) => {
        a.occurrences = []
        a.materialLoss = [{ rootId: root(d).rootId, reason: i ? "material-incomplete" : "intentional-exclusion" }]
      })
    })
    expect(q(s).rootLosses.map((l) => l.reason)).toEqual(["intentional-exclusion", "material-incomplete"])
    expect(q(s).capture).toEqual(applicable(rational(0)))
  },
  D3: () => {
    const a = reseal(fixture(), (s) => {
        const extra = {...root(s),rootId:"second-root"}
        s.cases[0]!.roots.push(extra)
      }),
      b = candidate(a, (s) => {
        s.cases[0]!.attempts.forEach((a) => (a.occurrences = s.cases[0]!.roots.map(r=>({...structuredClone(occurrence(fixture())),id:r.rootId,disposition:{kind:"known",rootId:r.rootId}}))))
        attempt(s).receipt!.physicalUsage = { kind: "unknown", reason: "unsettled" }
      })
    expect(computeMetrics(b).cost.kind).toBe("unavailable")
    expect(compareMetrics(a, b).verdict).toBe("promote")
  },
  D4: () => {
    const a = fixture()
    expect(computeMetrics(a).cost).toEqual({ kind: "unavailable", reason: "missing-price" })
    const s = reseal(a, (d) => {
      priced(d)
      for (const a of d.cases[0]!.attempts) {
        const u = knownUsage(0, 0)
        Object.assign(u, { uncachedInput: 1, cacheRead: 2, cacheWrite: 3, visibleOutput: 4, reasoningOutput: 5 })
        a.receipt!.logicalUsage = u
        a.receipt!.physicalUsage = u
      }
    })
    expect(computeMetrics(s).cost).toEqual(applicable(rational(4 * (2 + 6 + 15 + 28 + 55), 1000000)))
  },
  D5: () => {
    const a = reseal(fixture(), priced),
      b = candidate(a, (s) => {
        s.batch.provenance.acceptance = "previously-observed"
        for (const a of s.cases[0]!.attempts) {
          a.receipt!.physicalUsage = knownUsage(1, 0)
          a.receipt!.logicalUsage = knownUsage(1, 0)
        }
      })
    expect(compareMetrics(a, b).promotionTier).toBe("provisional")
  },
  D6: () => {
    const a = reseal(fixture(), (s) => {
        s.batch.config.rules.scope = "family-clustered"
        s.batch.suite = "acceptance"
        s.batch.provenance.exposureReceipt = hashJson("new-blind-truth-audit")
        s.batch.provenance.acceptance = "first-observation"
        s.batch.config.rules.primaryEndpoint = "capture"
        const c = s.cases[0]!
        s.cases = Array.from({ length: 20 }, (_, i) => {
          const copy = structuredClone(c)
          copy.caseId = `case-${i}`
          copy.familyId = `family-${i}`
          copy.leakageGroup = `group-${i}`
          copy.snapshot = { baseSha: String(i).padStart(40,"0"), headSha:String(i+100).padStart(40,"0") }
          copy.attempts.forEach((a, j) => {
            a.observationId = hashJson(`${i}/${j}`)
            a.receipt!.physicalRunId = crypto.randomUUID()
            if (j < 3) a.occurrences = []
          })
          return copy
        })
      }),
      b = candidate(a, (s) =>
        s.cases.forEach((c) =>
          c.attempts.forEach((a) => (a.occurrences = structuredClone(attempt(fixture()).occurrences)))
        )
      )
    expect(compareMetrics(a, b)).toMatchObject({ verdict: "promote", promotionTier: "provisional" })
    const pilot = (s: SealedEvaluation) => {
      s.batch.config.rules.mde.priorFamilyEffects = Array.from({length:20},(_,i) => rational(10 + i % 3,100))
    }
    const qualifiedA = reseal(a, pilot),
      qualifiedB = reseal(b, pilot)
    expect(compareMetrics(qualifiedA, qualifiedB)).toMatchObject({ verdict: "promote", promotionTier: "confirmed" })
    const degenerate=reseal(qualifiedA,s=>{s.batch.config.rules.mde.priorFamilyEffects=Array(20).fill(rational(1,10))})
    expect(mdePreflight(degenerate.batch.config.rules,20)).toMatchObject({passes:false,reason:"degenerate-pilot-variance"})
    const clone=(s:SealedEvaluation)=>s.cases.forEach(c=>{c.snapshot=structuredClone(s.cases[0]!.snapshot)})
    expect(compareMetrics(reseal(qualifiedA,clone),reseal(qualifiedB,clone)).promotionTier).toBe("provisional")
    const wrongReceipt=reseal(qualifiedB,s=>{s.batch.batchId=crypto.randomUUID();s.batch.provenance.exposureReceipt=hashJson("different-reservation")})
    expect(compareMetrics(qualifiedA,wrongReceipt).promotionTier).toBe("provisional")
    const efficientA=reseal(qualifiedA,priced), efficientB=candidate(efficientA,s=>s.cases.forEach(c=>c.attempts.forEach(a=>{a.receipt!.physicalUsage=knownUsage(1,1);a.receipt!.logicalUsage=knownUsage(1,1)})))
    expect(compareMetrics(efficientA,efficientB)).toMatchObject({promotionTier:"provisional",reasonCodes:["efficiency-provisional-only"]})
    expect(
      exactSignFlip(
        Array.from({ length: 21 }, (_, i) => rational(2n ** BigInt(i))),
        1048576
      )
    ).toEqual({
      kind: "unavailable",
      reason: "exact-computation-limit"
    })
  },
  D7: () => {
    const a = fixture()
    expect(q(a).recheckBalancedAccuracy).toEqual({ kind: "not-applicable", reason: "task-absent" })
    const required = reseal(a, (s) => s.batch.config.rules.requiredCapabilities.push("recheck"))
    expect(compareMetrics(required, candidate(required)).verdict).toBe("not-comparable")
  },
  D8: () => {
    const a = reseal(fixture(), (s) => {
      const c = cleanCase(s)
      c.attempts[0]!.occurrences = [{ ...occurrence(s), disposition: { kind: "false-positive" } }]
      c.attempts[1]!.execution = "missing"
      c.attempts[1]!.receipt = null
    })
    expect(q(a).cleanQuietRate).toEqual(applicable(rational(1, 2)))
    expect(q(a).cleanUniqueAlertsPer100).toEqual(applicable(rational(25)))
  }
}
for (const [id, run] of Object.entries(matrix)) {
  // D6 repeatedly scores and resamples a 20-family fixture.
  test("Segment 7 red-team " + id, run, id === "D6" ? 15_000 : undefined)
}
test("the red-team matrix contains every required acceptance row", () => expect(Object.keys(matrix)).toHaveLength(34))
test("current strict evaluation schemas reject old and unversioned inputs", () => {
  const v = vector(),
    o = v.observation(0)
  for (const schemaVersion of [1, 2])
    expect(evalConfigSchema.safeParse({ ...v.batch.config, schemaVersion }).success).toBe(false)
  for (const schemaVersion of [1, 2, 3])
    expect(frozenBatchSchema.safeParse({ ...v.batch, schemaVersion }).success).toBe(false)
  const { schemaVersion: _version, ...old } = o
  expect(observationSchema.safeParse(old).success).toBe(false)
  expect(observationSchema.safeParse({ ...o, schemaVersion: 1 }).success).toBe(false)
  expect(comparisonReportSchema.safeParse({ verdict: "promote" }).success).toBe(false)
  expect(metricReportSchema.safeParse({ ...computeMetrics(fixture()), version: "metrics-v3" }).success).toBe(false)
})
test("verification false kills require every discovered occurrence to be rejected", () => {
  const a = reseal(fixture(), (s) => {
    for (const a of s.cases[0]!.attempts)
      a.occurrences.forEach((o) => {
        o.displayed = false
        o.stage = "verification-reject"
      })
  })
  expect(q(a).verificationFalseKillRate).toEqual(applicable(rational(1)))
  const b = candidate(a, (s) => {
    for (const a of s.cases[0]!.attempts)
      a.occurrences.push({ ...a.occurrences[0]!, id: "survivor", displayed: true, stage: "displayed" })
  })
  expect(q(b).verificationFalseKillRate).toEqual(applicable(rational(0)))
  const base = reseal(fixture(), (s) => {
    s.batch.config.rules.margins.highRecall = rational(1)
    s.batch.config.rules.margins.groundedValidity = rational(1)
    for (const a of s.cases[0]!.attempts)
      a.occurrences.push({ ...a.occurrences[0]!, id: "fp", disposition: { kind: "false-positive" } })
  })
  const killed = candidate(base, (s) => {
    for (const a of s.cases[0]!.attempts) {
      a.occurrences[0]!.displayed = false
      a.occurrences[0]!.stage = "verification-reject"
    }
  })
  expect(compareMetrics(base, killed).reasonCodes).toEqual(["verificationFalseKillRate-regression"])
})

test("bounded pending completions cannot erase a critical veto in another case", () => {
  const a = reseal(fixture(), (s) => {
    root(s).severity = "critical"
    cleanCase(s)
  })
  const b = candidate(a, (s) => {
    s.cases.find((c) => c.caseKind === "defect")!.attempts.forEach((a) => (a.occurrences = []))
    const c = s.cases.find((c) => c.caseKind === "clean")!
    c.attempts[0]!.occurrences = [pendingCard(fixture()), { ...pendingCard(fixture()), id: "other-pending" }]
  })
  expect(compareMetrics(a, b).verdict).toBe("keep-baseline")
  for (const first of ["false-positive", "undecidable", "novel"] as const)
    for (const second of ["false-positive", "undecidable", "novel"] as const) {
      const completed = reseal(b, (s) => {
        const cards = s.cases.find((c) => c.caseKind === "clean")!.attempts[0]!.occurrences
        for (const [i, kind] of [first, second].entries())
          cards[i]!.disposition = kind === "novel" ? { kind, rootId: `novel-${i}` } : { kind }
      })
      expect(compareMetrics(a, completed).verdict).toBe("keep-baseline")
    }
})
test("false addressed predictions fail safety even when balanced accuracy is unchanged", () => {
  const a = reseal(fixture(), (s) => {
    s.cases[0]!.supportedTasks.push("recheck")
    for (const a of s.cases[0]!.attempts)
      a.rechecks = [
        { taskId: hashJson("persist"), actual: "persists", predicted: "persists", provenance: hashJson(1) },
        { taskId: hashJson("addressed"), actual: "addressed", predicted: "unknown-model", provenance: hashJson(2) }
      ]
  })
  const b = candidate(a, (s) => {
    for (const a of s.cases[0]!.attempts) a.rechecks.forEach((r) => (r.predicted = "addressed"))
  })
  expect(q(a).recheckBalancedAccuracy).toEqual(q(b).recheckBalancedAccuracy)
  expect(compareMetrics(a, b).reasonCodes).toEqual(["falseAddressedRate-regression"])
})

test("sealing preserves repeatable scoring with roots supplied in arbitrary order", () => {
  const s = reseal(fixture(), (s) => s.cases[0]!.roots.push({ ...root(s), rootId: "aaa-first" }))
  expect(computeMetrics(s).endToEnd.capture).toEqual(applicable(rational(1, 2)))
})

test("external-shaped proxy slice seals unresolved roots, strict/tolerant assignments, failures, and positive-only pilots", () => {
  const external = reseal(fixture(), s => {
    s.batch.evidenceClass = "automated-locator-proxy"
    s.batch.adapterVersion = "swr-bench-v2"
    s.batch.matcherVersion = "synthetic-locator-v1"
    s.batch.config.rules.minimumCoverage = rational(3,4)
    s.batch.config.rules.minimumMappingCoverage = rational(1,2)
    s.batch.config.rules.scope = "family-clustered"
    const c = s.cases[0]!
    c.evidenceClass = "automated-locator-proxy"
    c.roots.push({...root(s),rootId:"unresolved-root",locationState:"location-unresolved"})
    for (const a of c.attempts) {
      a.occurrences[0]!.tolerantDisposition = a.occurrences[0]!.disposition
      a.occurrences.push({...a.occurrences[0]!,id:"nearby",disposition:{kind:"false-positive"},tolerantDisposition:{kind:"novel",rootId:"tolerant-match"}})
      // A tolerant-only assignment to the resolved root is a duplicate, not a new TP.
      a.occurrences[1]!.tolerantDisposition = {kind:"known",rootId:root(s).rootId}
    }
    c.attempts[0]!.execution = "failed"; c.attempts[0]!.occurrences = []
    const clean = cleanCase(s)
    clean.evidenceClass = "automated-locator-proxy"
    clean.attempts[0]!.occurrences = [{...occurrence(fixture()),id:"clean-alert",disposition:{kind:"false-positive"},tolerantDisposition:{kind:"false-positive"}}]
  })
  const m = computeMetrics(external)
  expect(m.counts).toMatchObject({scheduled:8,failed:2,complete:6})
  expect(m.endToEnd.proxy?.locatorRecall).toEqual(applicable(rational(3,8)))
  expect(m.endToEnd.proxy?.mappingCoverage).toEqual(applicable(rational(1,2)))
  expect(m.endToEnd.rootLosses.filter(r=>r.reason === "location-unresolved")).toHaveLength(4)
  expect(m.perProtocol.capture).toEqual(applicable(rational(1)))
  // Change tolerant mapping only; strict ledger remains unchanged.
  const divergent = reseal(external,s=>s.cases.find(c=>c.caseKind==="defect")!.attempts.forEach(a=>a.occurrences.forEach(o=>{o.tolerantDisposition={kind:"false-positive"}})))
  expect(q(divergent).proxy?.locatorValidityStrict).toEqual(q(external).proxy?.locatorValidityStrict)
  expect(q(divergent).proxy?.locatorValidityTolerant).not.toEqual(q(external).proxy?.locatorValidityTolerant)
  const failedOnly=reseal(external,s=>s.cases.forEach(c=>c.attempts.forEach(a=>{a.execution="failed"})))
  expect(computeMetrics(failedOnly).perProtocol.proxy).not.toBeNull()
  const comparison = compareMetrics(external,candidate(external))
  expect(comparison.gates.find(g=>g.code==="mapping-coverage")?.passed).toBe(true)
  const strict = reseal(external,s=>{s.batch.config.rules.minimumMappingCoverage=rational(1)})
  expect(compareMetrics(strict,candidate(strict)).reasonCodes).toEqual(["insufficient-mapping-coverage"])
  const positiveOnly = reseal(external,s=>{
    s.cases=s.cases.filter(c=>c.caseKind==="defect")
    s.batch.adapterVersion="aacr-bench-v2-v2"
    s.batch.config.repeats=1
    s.cases.forEach(c=>{c.attempts=c.attempts.slice(1,2)})
  })
  expect(q(positiveOnly).cleanQuietRate).toEqual({kind:"not-applicable",reason:"no-clean-cases"})
  expect(q(positiveOnly).recheckBalancedAccuracy).toEqual({kind:"not-applicable",reason:"task-absent"})
  expect(q(positiveOnly).pass["3"]).toEqual({kind:"not-applicable",reason:"insufficient-repeats"})
  expect(compareMetrics(positiveOnly,candidate(positiveOnly)).verdict).not.toBe("not-comparable")
})

test("unbiased bootstrap agrees with the exhaustive four-repeat reference and cannot promote 2/4 versus 3/4", () => {
  let nonpositive = 0
  for (let a=0;a<256;a++) for (let b=0;b<256;b++) {
    const successes=(v:number,cut:number)=>Array.from({length:4},(_,i)=>(Math.floor(v/4**i)%4)<cut ? 1 : 0).reduce<number>((n,x)=>n+x,0)
    if(successes(b,3)-successes(a,2)<=0) nonpositive++
  }
  expect(nonpositive).toBe(22576)
  const a=reseal(fixture(),s=>{s.cases[0]!.attempts.slice(2).forEach(a=>{a.occurrences=[]});s.batch.config.rules.resamples=10000})
  const b=candidate(a,s=>{s.cases[0]!.attempts[2]!.occurrences=structuredClone([occurrence(fixture())])})
  const bound=bounds(a,b,"capture")!
  expect(compareRational(bound.lower,rational(0))).toBeLessThanOrEqual(0)
  expect(compareMetrics(a,b).verdict).not.toBe("promote")
  const random=seeded(1), draws=Array.from({length:32},()=>random(4))
  expect(new Set(draws.slice(0,4)).size).toBeLessThan(4)
})

test("family bootstrap keeps paired clusters intact and isolates duplicate draws", () => {
  const a=reseal(fixture(),s=>{
    s.batch.config.rules.scope="family-clustered"
    s.cases[0]!.attempts.forEach((a,i)=>a.occurrences.push(...Array.from({length:i},(_,j)=>({...a.occurrences[0]!,id:`fp-${j}`,disposition:{kind:"false-positive" as const}}))))
    const second=structuredClone(s.cases[0]!)
    second.caseId="second";second.familyId="second";second.leakageGroup="second"
    second.attempts.forEach((a,i)=>{a.observationId=hashJson(`cluster${i}`);a.receipt!.physicalRunId=crypto.randomUUID();a.occurrences.push({...a.occurrences[0]!,id:"fp",disposition:{kind:"false-positive"}})})
    s.cases.push(second)
  })
  expect(bounds(a,candidate(a),"groundedValidity")).toEqual({lower:rational(0),upper:rational(0)})
  expect(bounds(a,candidate(a),"capture")).toEqual({lower:rational(0),upper:rational(0)})
})

test("critical pending capacity, failed clean quietness, and unresolved clean novelty respect completion invariants", () => {
  const a=reseal(fixture(),s=>{
    root(s).severity="critical"
    s.cases[0]!.roots.push({...root(s),rootId:"critical-two"})
    s.cases[0]!.attempts.forEach(a=>a.occurrences.push({...a.occurrences[0]!,id:"two",disposition:{kind:"known",rootId:"critical-two"}}))
    cleanCase(s)
  })
  const b=candidate(a,s=>s.cases.find(c=>c.caseKind==="defect")!.attempts.forEach((a,i)=>{a.occurrences=i===0?[pendingCard(fixture())]:[]}))
  expect(compareMetrics(a,b).reasonCodes).toEqual(["critical-deterministic-loss"])
  const rescuable=candidate(a,s=>s.cases.find(c=>c.caseKind==="defect")!.attempts.forEach((a,i)=>{a.occurrences=i<2?[pendingCard(fixture())]:[]}))
  expect(compareMetrics(a,rescuable)).toMatchObject({verdict:"inconclusive",reasonCodes:["incomplete-quality-evidence"]})
  const partialCritical=reseal(fixture(),s=>{root(s).severity="critical"})
  const threeOfFour=candidate(partialCritical,s=>{s.cases[0]!.attempts[0]!.occurrences=[]})
  expect(compareMetrics(partialCritical,threeOfFour).gates.find(g=>g.code==="critical-deterministic-loss")?.passed).toBe(true)
  const failed=candidate(a,s=>{s.cases.find(c=>c.caseKind==="clean")!.attempts.forEach(a=>{a.execution="failed"})})
  expect(compareMetrics(a,failed).reasonCodes).toEqual(["quietness-regression"])
  const pending=candidate(a,s=>{s.cases.find(c=>c.caseKind==="clean")!.attempts.forEach(a=>{a.occurrences=[pendingCard(fixture())]})})
  expect(compareMetrics(a,pending)).toMatchObject({verdict:"inconclusive",reasonCodes:["incomplete-quality-evidence"]})
})

test("candidate-cap pending cards cannot hide a later proven false kill", () => {
  const s=reseal(fixture(),s=>s.cases[0]!.attempts.forEach(a=>{
    a.occurrences[0]!.displayed=false;a.occurrences[0]!.stage="verification-reject"
    a.occurrences.push({...pendingCard(fixture()),displayed:false,stage:"candidate-cap"})
  }))
  expect(q(s).rootLosses.every(r=>r.reason==="verification-reject")).toBe(true)
  expect(q(s).verificationFalseKillRate).toEqual(applicable(rational(1)))
})

test("selected-arm USD claims require settled physical usage and latency compares paired ratios", () => {
  const mkCases=(leftWalls:number[],rightWalls:number[])=>{
    const base=reseal(fixture(),s=>{
      priced(s);s.arm="standard"
      s.cases=leftWalls.map((wall,idx)=>{
        const copy=structuredClone(s.cases[0]!)
        copy.caseId=`lat-${idx}`;copy.familyId=`fam-${idx}`;copy.leakageGroup=`grp-${idx}`
        copy.snapshot={baseSha:String(idx).padStart(40,"0"),headSha:String(idx+50).padStart(40,"0")}
        copy.attempts.forEach((att,j)=>{att.observationId=hashJson(["lat",idx,j]);att.receipt!.physicalRunId=crypto.randomUUID();att.receipt!.wallMs=wall})
        return copy
      })
    })
    const cand=candidate(base,s=>{
      s.cases.forEach((c,idx)=>c.attempts.forEach(att=>{
        att.receipt!.wallMs=rightWalls[idx]!
        att.receipt!.physicalUsage=knownUsage(1,1);att.receipt!.logicalUsage=knownUsage(1,1)
      }))
    })
    return {base,cand}
  }
  const {base:a,cand:b}=mkCases([1,2,100,100],[2,3,4,100])
  expect(compareMetrics(a,b).gates.find(g=>g.code==="efficiency-superiority")?.passed).toBe(false)
  const permute=(s:SealedEvaluation)=>reseal(s,d=>{
    for(const c of d.cases){c.attempts.reverse();c.attempts.forEach((att,i)=>{att.repeat=11+i})}
  })
  const ordered=mkCases([100,100,100,100],[50,50,50,50])
  ordered.base=reseal(ordered.base,s=>{s.cases[0]!.attempts.forEach((att,i)=>{att.receipt!.wallMs=[100,110,90,120][i]!})})
  ordered.cand=candidate(ordered.base,s=>{s.cases[0]!.attempts.forEach((att,i)=>{att.receipt!.wallMs=[40,55,45,60][i]!;att.receipt!.physicalUsage=knownUsage(1,1);att.receipt!.logicalUsage=knownUsage(1,1)})})
  expect(compareMetrics(permute(ordered.base),permute(ordered.cand))).toMatchObject({
    verdict:compareMetrics(ordered.base,ordered.cand).verdict,
    gates:compareMetrics(ordered.base,ordered.cand).gates
  })
  const projected=reseal(b,s=>s.cases.forEach(c=>c.attempts.forEach(att=>{att.receipt!.wallMs=1;att.receipt!.timingProvenance="projected"})))
  expect(compareMetrics(a,projected).gates.find(g=>g.code==="efficiency-superiority")?.passed).toBe(false)
  const unknown=reseal(b,s=>{attempt(s).receipt!.physicalUsage={kind:"unknown",reason:"unsettled"}})
  expect(computeMetrics(unknown).tokens.unknownRuns).toBe(1)
  expect(computeMetrics(unknown).cost.kind).toBe("unavailable")
})

test.each([
  ["control-a-paired.json","paired-a","paired-b"],
  ["control-a-full-flow.json","full-a","full-b"],
  ["control-b.json","monolithic","forced-specialists"],
  ["control-b.json","monolithic","tiered-specialists"]
] as const)("committed %s compares selected %s vs %s with shared capabilities",async(file,leftArm,rightArm)=>{
  const config=evalConfigSchema.parse(await Bun.file(`evals/configs/${file}`).json())
  const data=reseal(fixture(),s=>{
    s.batch.config=config
    s.batch.provenance.registeredVariants["discovery-policy"].push(hashJson({kind:"forced-specialists"}),hashJson({kind:"tiered-specialists",classifierVersion:"scope-v1"}))
    cleanCase(s)
    for(const c of s.cases){
      c.attempts=c.attempts.slice(0,config.repeats)
      if(config.rules.requiredCapabilities.includes("recheck")){
        c.supportedTasks.push("recheck")
        c.attempts.forEach(a=>{a.rechecks=[{taskId:hashJson("persist"),actual:"persists",predicted:"persists",provenance:hashJson(1)},{taskId:hashJson("fix"),actual:"addressed",predicted:"addressed",provenance:hashJson(2)}]})
      }
      c.attempts=c.attempts.flatMap(a=>[leftArm,rightArm].map(arm=>({...structuredClone(a),arm,observationId:hashJson([a.observationId,arm]),receipt:{...a.receipt!,physicalRunId:crypto.randomUUID(),timingProvenance:arm==="paired-a"?"projected" as const:"measured" as const}})))
    }
  })
  const a=reseal(data,s=>{s.arm=leftArm}),b=reseal(data,s=>{s.arm=rightArm})
  const report=compareMetrics(a,b)
  expect(report.gates[0]).toMatchObject({stage:0,code:"comparability",passed:true})
  expect(report.changedFactors).toEqual([config.experiment==="control-b"?"discovery-policy":"verification-policy"])
  expect(report.verdict).toBe("keep-baseline")
  if(config.experiment.startsWith("control-a")){
    const required=reseal(a,s=>s.batch.config.rules.requiredCapabilities.push("recheck")),candidateRequired=reseal(b,s=>s.batch.config.rules.requiredCapabilities.push("recheck"))
    expect(compareMetrics(required,candidateRequired).reasonCodes.join()).toContain("required-recheck-absent")
  }
})

test("local external fixtures fail Stage 0 even with otherwise comparable treatments", () => {
  const local = reseal(fixture(), s => { s.batch.suite = "external-local:swr-bench" })
  const report = compareMetrics(local, local)
  expect(report.verdict).toBe("not-comparable")
  expect(report.reasonCodes.join(",")).toContain("local-unverified-fixture")
  expect(report.promotionTier).toBe("none")
})
