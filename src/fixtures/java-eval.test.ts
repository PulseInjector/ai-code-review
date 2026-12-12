import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { hashJson } from "../canonical-json"
import { prepareContext } from "../context"
import { buildDiscoveryPrompts } from "../discovery"
import { caseCatalogSchema, createJavaEvalRepository, readCaseCatalog, readFamilyTruth, parseFamilyTruth, runJavaEvalOracle, truthSchema } from "./java-eval"

const catalog = await readCaseCatalog()
let scratch: string
beforeAll(async () => { scratch = await mkdtemp(join(await realpath(tmpdir()), "java-eval-suite-")) })
afterAll(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }) })

test("the quality catalog has eight isolated families, four categories per split, and 24 real review ranges", () => {
  expect(catalog.families).toHaveLength(8)
  expect(catalog.families.flatMap(({ cases }) => cases)).toHaveLength(24)
  for (const suite of ["dev", "acceptance"]) {
    const families = catalog.families.filter((family) => family.suite === suite)
    expect(families).toHaveLength(4)
    expect(new Set(families.map(({ category }) => category)).size).toBe(4)
  }
  const crossing = structuredClone(catalog)
  crossing.families.find(({ suite }) => suite === "acceptance")!.leakageGroup = crossing.families[0]!.leakageGroup
  expect(caseCatalogSchema.safeParse(crossing).success).toBe(false)
  const duplicate = structuredClone(catalog)
  duplicate.families.push(duplicate.families[0]!)
  expect(caseCatalogSchema.safeParse(duplicate).success).toBe(false)
})

for (const family of catalog.families) {
  test(`${family.familyId}: fixed commits, source walkthrough, four external oracles and label-free snapshots`, async () => {
    const directory = join(scratch, family.familyId)
    const commits = await createJavaEvalRepository({ directory, family })
    expect(commits).toEqual(family.commits)
    expect(commits).toEqual(JSON.parse(await readFile(new URL(`../../fixtures/java-eval/${family.suite}/${family.familyId}/commits.json`, import.meta.url), "utf8")))
    const truth = await readFamilyTruth(family)
    expect(truth.adjudicator.kind).toBe("agent-maintainer")
    expect(truth.cases.find(({ expected }) => expected === "defect")?.roots).toHaveLength(1)
    for (const kind of ["base", "defect", "normal", "fix", "persist"] as const) {
      const oracle = await runJavaEvalOracle({ directory, family, sha: commits[kind], classesDirectory: join(scratch, `${family.familyId}-classes-${kind}`) })
      expect(oracle.exitCode).toBe(kind === "defect" || kind === "persist" ? 1 : 0)
      if (kind !== "defect" && kind !== "persist") expect(oracle.stdout).toContain("JAVA_EVAL_ORACLE_OK")
      else expect(oracle.stderr).toMatch(/AssertionError|NullPointerException/u)
    }
    for (const entry of family.cases) {
      expect(entry.baseSha).not.toBe(entry.headSha)
      const out = join(scratch, `${entry.caseId.replace(":", "-")}-material`)
      const context = await prepareContext({ repo: directory, base: entry.baseSha, head: entry.headSha, out })
      expect(context.status).toBe("complete")
      expect(context.changes.length).toBeGreaterThan(0)
      expect(context.files.every(({ path }) => family.files.includes(path))).toBe(true)
      const prompts = await buildDiscoveryPrompts(context, join(out, "material"))
      const modelInput = `${JSON.stringify(context)}\n${JSON.stringify(prompts)}`
      for (const sentinel of [truth.sentinel, "S4_TRUTH_CONTROLLER_ONLY_", "JAVA_EVAL_ORACLE_OK", "EvalAssertions", "agent-maintainer"]) expect(modelInput).not.toContain(sentinel)
      for (const file of await readdir(join(out, "material"), { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue
        const text = await readFile(join(file.parentPath, file.name), "utf8")
        expect(text).not.toContain(truth.sentinel)
        expect(text).not.toContain("JAVA_EVAL_ORACLE_OK")
        expect(text).not.toContain("EvalAssertions")
      }
    }
    const tracked = Bun.spawnSync(["git", "-C", directory, "ls-tree", "-r", "--name-only", commits.defect], { stdout: "pipe" })
    expect(new TextDecoder().decode(tracked.stdout).trim().split("\n").sort()).toEqual(family.files)
  }, 30_000)
}

test("the live-discovered proration overflow remains a proven novel root in current frozen truth", async () => {
  const family = catalog.families.find(({ familyId }) => familyId === "dev-computed")
  if (!family) throw new Error("missing proration family")
  const directory = join(scratch, "proration-overflow-regression")
  const commits = await createJavaEvalRepository({ directory, family })
  const assertion = new URL("../../evals/assertions/regressions/proration-overflow/OverflowAssertions.java", import.meta.url)
  for (const kind of ["defect", "normal", "fix"] as const) {
    const classes = join(scratch, `overflow-classes-${kind}`)
    await mkdir(classes)
    const original = await runJavaEvalOracle({ directory, family, sha: commits[kind], classesDirectory: classes })
    expect(original.exitCode).toBe(kind === "defect" ? 1 : 0)
    const compiled = Bun.spawnSync(["javac", "-cp", classes, "-d", classes, assertion.pathname], { stdout: "pipe", stderr: "pipe" })
    expect(compiled.exitCode).toBe(0)
    const proof = Bun.spawnSync(["java", "-cp", classes, "example.OverflowAssertions"], { stdout: "pipe", stderr: "pipe" })
    expect(proof.exitCode).toBe(kind === "fix" ? 1 : 0)
    if (kind === "fix") expect(new TextDecoder().decode(proof.stderr)).toContain("integer product overflow: expected 100000000 but got -38547332")
  }
}, 15_000)

test("truth roots are independent of snapshot kind and existing development truth digests stay frozen", async () => {
  const families = catalog.families.filter(({ suite }) => suite === "dev")
  const truths = await Promise.all(families.map(readFamilyTruth))
  expect(hashJson(truths)).toBe(catalog.truthDigests.dev)
  for (const truth of truths) for (const entry of truth.cases) expect(entry.roots.length === 0).toBe(entry.caseKind !== "defect")
  const family = families[0]!, truth = structuredClone(truths[0]!)
  const defect = truth.cases.find(({ expected }) => expected === "defect")!
  for (const entry of truth.cases) entry.roots = [defect.roots[0]!, { ...defect.roots[0]!, rootId: "additional-known-root" }]
  expect(parseFamilyTruth(family, truth).cases.every(({ roots }) => roots.length === 2)).toBe(true)
  defect.roots = []
  expect(() => parseFamilyTruth(family, truth)).toThrow("truth does not match the fixed family")
})


test("catalog and truth reject earlier schemas and preserve observed acceptance exposure",async()=>{
 expect(caseCatalogSchema.safeParse({...catalog,schemaVersion:1}).success).toBe(false)
 expect(truthSchema.safeParse({...await readFamilyTruth(catalog.families[0]!),schemaVersion:1}).success).toBe(false)
 expect(catalog.observedTruthDigests).toContain(catalog.truthDigests.acceptance)
 expect(catalog.observedTruthDigests.length).toBeGreaterThanOrEqual(2)
})
