import { readCaseCatalog, serviceFamilyIdSchema, serviceSplitSchema } from "./java-eval"
export { serviceFamilyIdSchema, serviceSplitSchema } from "./java-eval"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { z } from "zod"
import { hashText } from "../canonical-json"
import { relativePathSchema } from "../contracts"
import { gitHardening, hardenedGitEnvironment } from "../git-blobs"
import { gitShaSchema, serviceSourceIdSchema } from "../identity"
import { parseServiceContext } from "../service-context"

const root = join(import.meta.dir, "../..")
export const serviceCaseKindSchema = z.enum(["defect", "normal", "fix"])
const categories = z.enum(["consumer", "provider", "cycle", "loop"])
const fixtureSchema = z.strictObject({ schemaVersion: z.literal(3), familyId: serviceFamilyIdSchema, split: serviceSplitSchema,
  category: categories, service: serviceSourceIdSchema, sibling: serviceSourceIdSchema, symbol: z.string().regex(/^[a-zA-Z]+$/u), targetPath: relativePathSchema,
  base: z.string(), defect: z.string(), normal: z.string(), fix: z.string(), contract: z.string() })
const lineRange = z.strictObject({ startLine: z.int().positive(), endLine: z.int().positive() })
  .refine(({ startLine, endLine }) => startLine <= endLine, "invalid truth line range")
const rootPattern = z.string().min(1).max(500).refine(pattern => {
  try { new RegExp(pattern, "iu"); return true } catch { return false }
}, "invalid truth regex")
export const serviceTruthSchema = z.strictObject({ schemaVersion: z.literal(4), familyId: serviceFamilyIdSchema,
  sentinel: z.string().startsWith("S3_SERVICE_TRUTH_").max(128), oracle: z.string().min(1).max(2_000), requiredRootPatterns: z.array(rootPattern).length(2),
  targetLines: lineRange, decisiveContractLines: lineRange, forbiddenNegationPatterns: z.array(rootPattern).max(8).optional() })
export type ServiceFamily = z.infer<typeof fixtureSchema>
export type ServiceSplit = z.infer<typeof serviceSplitSchema>

export async function readServiceFamilies(split: ServiceSplit) {
  const { serviceFamilies } = await readCaseCatalog()
  return Promise.all(serviceFamilies.filter(family => family.split === split).map(async ({ familyId: id }) => {
    const category = id.split("-").at(-1)
    const fixture = fixtureSchema.parse(JSON.parse(await readFile(join(root, "fixtures/service-context", split, id + ".json"), "utf8")))
    if (fixture.familyId !== id || fixture.split !== split || fixture.category !== category) throw new Error("service fixture identity mismatch")
    return fixture
  }))
}

export async function readServiceTruth(family: Pick<ServiceFamily, "split" | "familyId">) {
  const truth = serviceTruthSchema.parse(JSON.parse(await readFile(join(root, "evals/labels/service-context", family.split, family.familyId + ".json"), "utf8")))
  if (truth.familyId !== family.familyId) throw new Error("service truth identity mismatch")
  return truth
}

export function fixtureGit(directory: string, ...args: string[]): string {
  const env = { ...hardenedGitEnvironment(), GIT_DEFAULT_HASH: "sha1",
    GIT_AUTHOR_NAME: "Service Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Service Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" }
  const result = Bun.spawnSync(["git", ...gitHardening, "-C", directory, ...args], { env, stdout: "pipe", stderr: "pipe", timeout: 15_000 })
  if (result.exitCode !== 0) throw new Error("service fixture Git command failed: " + result.stderr.toString().trim())
  return result.stdout.toString()
}

export async function createServiceContextRepositories(directory: string, family: ServiceFamily) {
  const target = join(directory, "target"), sibling = join(directory, "sibling"), contractPath = "contract.js"
  for (const repo of [target, sibling]) {
    await mkdir(repo, { recursive: true })
    fixtureGit(repo, "init", "--quiet", "--initial-branch=main")
  }
  const commit = (repo: string, message: string) => {
    fixtureGit(repo, "add", ".")
    fixtureGit(repo, "commit", "--quiet", "-m", message)
    return gitShaSchema.parse(fixtureGit(repo, "rev-parse", "HEAD").trim())
  }
  const sourceId = family.sibling + "-contract"
  await writeFile(join(sibling, contractPath), family.contract, { mode: 0o644 })
  const siblingSha = commit(sibling, "Pin the service contract")
  const spec = join(directory, "pack.json"), bundlePath = join(directory, "bundle.json")
  const range = { sourceId, startLine: 1, endLine: family.contract.trimEnd().split("\n").length }
  await writeFile(spec, JSON.stringify({ schemaVersion: 1, service: family.service,
    sources: [{ sourceId, service: family.sibling, repository: "fixture/" + family.sibling, repo: sibling, commitSha: siblingSha, path: contractPath }],
    contracts: [{ id: sourceId, ...range }],
    edges: family.category === "cycle" ? [{ id: family.sibling + "-" + family.service, from: family.sibling, to: family.service, ...range }] : [],
  }))
  const pack = Bun.spawnSync([process.execPath, join(root, "scripts/pack-service-context.ts"), "--spec", spec, "--out", bundlePath], { stdout: "pipe", stderr: "pipe", timeout: 20_000 })
  if (pack.exitCode !== 0) throw new Error("service fixture packing failed: " + pack.stderr.toString().trim())
  const bundleBytes = await readFile(bundlePath), bundle = parseServiceContext(bundleBytes)
  const file = join(target, family.targetPath)
  await mkdir(dirname(file), { recursive: true })
  const arms: ({ arm: "a" | "b" } & Record<"base" | "defect" | "normal" | "fix", z.infer<typeof gitShaSchema>>)[] = []
  for (const arm of ["a", "b"] as const) {
    if (arm === "b") {
      fixtureGit(target, "switch", "--quiet", "--orphan", "with-contract")
      await mkdir(dirname(file), { recursive: true })
      await mkdir(join(target, ".review"))
      await writeFile(join(target, ".review/service-context.json"), bundleBytes, { mode: 0o644 })
    }
    const save = async (kind: "base" | z.infer<typeof serviceCaseKindSchema>) => {
      await writeFile(file, family[kind], { mode: 0o644 })
      return commit(target, "Implement " + family.symbol + " (" + kind + ")")
    }
    const base = await save("base"), defect = await save("defect"), fix = await save("fix")
    fixtureGit(target, "switch", "--quiet", "--detach", base)
    const normal = await save("normal")
    arms.push({ arm, base, defect, normal, fix })
  }
  const cases = serviceCaseKindSchema.options.map(kind => {
    const ranges = arms.map(({ arm, base, defect, normal, fix }) => {
      const baseSha = kind === "fix" ? defect : base, headSha = { defect, normal, fix }[kind]
      const diff = fixtureGit(target, "diff", "--no-ext-diff", "--no-renames", baseSha, headSha, "--")
      if (!diff || fixtureGit(target, "diff", "--name-only", baseSha, headSha).trim() !== family.targetPath) throw new Error("invalid paired target diff")
      return { arm, baseSha, headSha, targetDiffDigest: hashText(diff) }
    })
    if (ranges[0]!.targetDiffDigest !== ranges[1]!.targetDiffDigest) throw new Error("service bundle changed the target diff")
    return { caseId: family.familyId + ":" + kind, familyId: family.familyId, kind, siblingSha, bundleDigest: bundle.bundleDigest, sourceId, sourceDigest: bundle.sources[0]!.sha256, targetPath: family.targetPath, ranges }
  })
  return { target, sibling, bundle, cases }
}
