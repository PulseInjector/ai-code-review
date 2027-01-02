import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { gitShaSchema, digestSchema } from "../identity"

const root = fileURLToPath(new URL("../../", import.meta.url))
const nameSchema = z.string().regex(/^(?:dev|acc)-[a-z]+$/u)
export const suiteSchema = z.enum(["dev", "acceptance"])
export const caseKindSchema = z.enum(["defect", "normal", "fix"])
export const categorySchema = z.enum(["cross-file-null", "condition-branch", "return-field-compat", "computed-result"])
export const familySchema = z.strictObject({
  familyId: nameSchema, suite: suiteSchema, leakageGroup: z.string().regex(/^[a-z][a-z-]+$/u), category: categorySchema,
  files: z.array(z.string().regex(/^src\/example\/[A-Za-z]+\.java$/u)).min(1),
  commits: z.strictObject({ base: gitShaSchema, defect: gitShaSchema, normal: gitShaSchema, fix: gitShaSchema, persist: gitShaSchema }),
  cases: z.array(z.strictObject({ caseId: z.string().regex(/^(?:dev|acc)-[a-z]+:(?:defect|normal|fix)$/u), kind: caseKindSchema, baseSha: gitShaSchema, headSha: gitShaSchema })).length(3),
}).refine((family) => new Set(family.files).size === family.files.length && new Set(family.cases.map(({ kind }) => kind)).size === 3 && family.cases.every((entry) => entry.caseId === `${family.familyId}:${entry.kind}` && entry.baseSha === family.commits[entry.kind === "fix" ? "defect" : "base"] && entry.headSha === family.commits[entry.kind]) && family.familyId.startsWith(family.suite === "dev" ? "dev-" : "acc-"), "family snapshots must have canonical identities and ranges")
export const serviceFamilyIdSchema = z.string().regex(/^service-(?:dev|holdout)-(?:consumer|provider|cycle|loop)$/u)
export const serviceSplitSchema = z.enum(["development", "holdout"])
const serviceFamiliesSchema = z.array(z.strictObject({ familyId: serviceFamilyIdSchema, split: serviceSplitSchema })).length(8)
  .refine(families => new Set(families.map(family => family.familyId)).size === 8 && families.every(family => family.familyId.startsWith(family.split === "development" ? "service-dev-" : "service-holdout-")), "service fixtures must use distinct families in their own split")
export const caseCatalogSchema = z.strictObject({ schemaVersion: z.literal(3), familyKind: z.literal("java-single-repo"), observedTruthDigests: z.array(digestSchema), truthDigests: z.strictObject({ dev: digestSchema, acceptance: digestSchema }), serviceFamilies: serviceFamiliesSchema, families: z.array(familySchema).min(1) }).refine(({ families }) => {
  const ids = families.map(({ familyId }) => familyId)
  if (new Set(ids).size !== ids.length) return false
  const groups = new Map<string, string>()
  for (const family of families) {
    const suite = groups.get(family.leakageGroup)
    if (suite !== undefined && suite !== family.suite) return false
    groups.set(family.leakageGroup, family.suite)
  }
  return true
}, "family identities and leakage groups cannot cross suites")
export type EvalFamily = z.infer<typeof familySchema>

export const truthSchema = z.strictObject({
  schemaVersion: z.literal(3), familyKind: z.literal("java-single-repo"), familyId: nameSchema, suite: suiteSchema,
  sentinel: z.string().startsWith("S4_TRUTH_CONTROLLER_ONLY_"),
  adjudicator: z.strictObject({ name: z.string().min(1), kind: z.literal("agent-maintainer"), date: z.iso.date(), basis: z.string().min(1) }),
  cases: z.array(z.strictObject({
    caseId: z.string(), caseKind: z.enum(["defect", "clean", "unlabeled"]), expected: z.enum(["defect", "normal", "fixed"]), rationale: z.string().min(1),
    roots: z.array(z.strictObject({ rootId: z.string().min(1), severity: z.enum(["critical", "high", "medium", "low", "unknown"]), businessRule: z.string().min(1), trigger: z.string().min(1), rootCause: z.string().min(1), consequence: z.string().min(1), paths: z.array(z.string()).min(1) })),
  })).length(3),
})
export type FamilyTruth = z.infer<typeof truthSchema>

export async function readCaseCatalog() {
  return caseCatalogSchema.parse(JSON.parse(await readFile(join(root, "evals/cases.json"), "utf8")))
}

export async function readFamilyTruth(family: EvalFamily): Promise<FamilyTruth> {
  return parseFamilyTruth(family, JSON.parse(await readFile(join(root, "evals/labels", family.suite, `${family.familyId}.json`), "utf8")))
}

export function parseFamilyTruth(family: EvalFamily, value: unknown): FamilyTruth {
  const truth = truthSchema.parse(value)
  if (truth.familyId !== family.familyId || truth.suite !== family.suite || truth.cases.some((entry) => !family.cases.some(({ caseId }) => caseId === entry.caseId)) || new Set(truth.cases.map(({ caseId }) => caseId)).size !== 3 || truth.cases.some((entry) => entry.caseKind === "defect" && entry.roots.length === 0)) throw new Error("truth does not match the fixed family")
  return truth
}

function command(args: string[], cwd?: string) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key]
  Object.assign(env, { GIT_AUTHOR_NAME: "AI Code Review Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "AI Code Review Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_DEFAULT_HASH: "sha1" })
  const result = Bun.spawnSync(args, { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 15_000 })
  if (result.exitCode !== 0) throw new Error(`${args[0]} failed: ${new TextDecoder().decode(result.stderr)}`)
  return new TextDecoder().decode(result.stdout).trim()
}
const git = (directory: string, ...args: string[]) => command(["git", "-c", "core.autocrlf=false", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", directory, ...args])

export async function createJavaEvalRepository(input: { directory: string; family: Pick<EvalFamily, "familyId" | "suite" | "files"> }) {
  const { directory, family } = input
  nameSchema.parse(family.familyId); suiteSchema.parse(family.suite)
  await mkdir(directory)
  await mkdir(join(directory, "src", "example"), { recursive: true })
  const source = join(root, "fixtures/java-eval", family.suite, family.familyId)
  for (const path of family.files) {
    z.string().regex(/^src\/example\/[A-Za-z]+\.java$/u).parse(path)
    const from = join(source, "base", path)
    if (!(await lstat(from)).isFile()) throw new Error("fixture business sources must be regular files")
    await writeFile(join(directory, path), await readFile(from), { mode: 0o644 })
    await chmod(join(directory, path), 0o644)
  }
  git(directory, "init", "--quiet", "--initial-branch=main")
  const commit = (kind: string) => { git(directory, "add", "."); git(directory, "commit", "--quiet", "-m", `${family.familyId}: ${kind}`); return gitShaSchema.parse(git(directory, "rev-parse", "HEAD")) }
  const base = commit("base")
  git(directory, "apply", join(source, "defect.patch")); const defect = commit("defect")
  git(directory, "apply", join(source, "fix.patch")); const fix = commit("fix")
  git(directory, "switch", "--quiet", "--detach", base)
  git(directory, "apply", join(source, "normal.patch")); const normal = commit("normal")
  git(directory, "switch", "--quiet", "--detach", defect)
  git(directory, "apply", join(source, "persist.patch")); const persist = commit("persist")
  return { base, defect, normal, fix, persist }
}

export async function runJavaEvalOracle(input: { directory: string; family: EvalFamily; sha: string; classesDirectory: string }) {
  git(input.directory, "switch", "--quiet", "--detach", gitShaSchema.parse(input.sha))
  await mkdir(input.classesDirectory, { recursive: true })
  command(["javac", "-d", input.classesDirectory, ...input.family.files.map((path) => join(input.directory, path)), join(root, "evals/assertions", input.family.suite, input.family.familyId, "EvalAssertions.java")])
  const result = Bun.spawnSync(["java", "-cp", input.classesDirectory, "example.EvalAssertions"], { stdout: "pipe", stderr: "pipe", timeout: 10_000 })
  return { exitCode: result.exitCode, stdout: new TextDecoder().decode(result.stdout), stderr: new TextDecoder().decode(result.stderr) }
}
