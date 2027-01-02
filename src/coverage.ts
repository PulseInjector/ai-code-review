import { z } from "zod"

export const exclusionSchema = z.strictObject({
  path: z.string().min(1), reason: z.enum(["security-policy", "generated", "vendored", "noise"]),
  ruleId: z.string().min(1), source: z.enum(["security", "registry", "base-attributes"]), sourceSha: z.string().nullable(),
})
export const incompletePathSchema = z.strictObject({
  path: z.string().min(1), reason: z.enum(["unsafe-path", "security-policy", "non-text", "non-regular", "unreadable-object", "changed-file-limit", "patch-limit", "snapshot-limit", "missing-required", "runtime-limit", "unfinished"]),
})
export const skipSchema = z.strictObject({ reason: z.enum(["no-changes", "all-paths-excluded"]) })
export type ExcludedPath = z.infer<typeof exclusionSchema>
export type IncompletePath = z.infer<typeof incompletePathSchema>
export const serviceContextPath = ".review/service-context.json"
export const isServiceContextPath = (path: string) => below(path.toLowerCase(), serviceContextPath)

export type CoveragePolicy = {
  baseSha: string
  paths: readonly string[]
  reservedServiceContextPaths?: ReadonlySet<string>
  migrationRoots?: readonly string[]
  attributes?: ReadonlyMap<string, readonly ("linguist-generated" | "linguist-vendored")[]>
}
export type PathAdmission =
  | { kind: "admitted"; forceRules: string[]; noiseRules: string[] }
  | { kind: "excluded"; forceRules: string[]; noiseRules: string[]; exclusion: ExcludedPath }
  | { kind: "incomplete"; forceRules: string[]; noiseRules: string[]; incomplete: IncompletePath }
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1)
const below = (path: string, root: string) => path === root || path.startsWith(`${root}/`)
const normalized = (path: string) => path.length > 0 && path.length <= 1_024 && !/[\\\0]/u.test(path) && !path.startsWith("/") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git")
const lockfiles = new Set(["bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "Gemfile.lock", "composer.lock", "Pipfile.lock", "poetry.lock", "uv.lock", "go.sum"])
const manifests = /^(?:package\.json|Cargo\.toml|pom\.xml|build\.gradle(?:\..+)?|settings\.gradle(?:\..+)?|go\.mod|pyproject\.toml|Gemfile|composer\.json|requirements.*\.txt|Pipfile|setup\.py|setup\.cfg|pnpm-workspace\.yaml|lerna\.json|gradle\.properties)$/u

export function classifyPath(path: string, policy: CoveragePolicy, content?: string): PathAdmission {
  return createCoverageClassifier(policy)(path, content)
}

export function createCoverageClassifier(policy: CoveragePolicy): (path: string, content?: string) => PathAdmission {
  const directoryOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")))
  const lockfileDirs = new Set(policy.paths.filter((path) => lockfiles.has(nameOf(path))).map(directoryOf))
  const helmRoots = policy.paths.filter((path) => nameOf(path) === "Chart.yaml").map(directoryOf)
  const kubeRoots = policy.paths.filter((path) => /^kustomization\.ya?ml$/u.test(nameOf(path))).map(directoryOf)
  return (path, content) => {
    const forceRules: string[] = [], noiseRules: string[] = [], name = nameOf(path), lower = name.toLowerCase()
    if (!normalized(path)) return { kind: "incomplete", forceRules, noiseRules, incomplete: { path, reason: "unsafe-path" } }
    if (isServiceContextPath(path) || policy.reservedServiceContextPaths?.has(path)) return {
      kind: "excluded", forceRules, noiseRules, exclusion: { path, reason: "security-policy", ruleId: "security.service-context", source: "security", sourceSha: null },
    }
    if (/(?:^|\/)(?:migrations?|db\/migrate)(?:\/|$)/iu.test(path) || /\.sql$/iu.test(path) || policy.migrationRoots?.some((root) => below(path, root))) forceRules.push("force.migration-sql")
    if (path.startsWith(".github/workflows/")) forceRules.push("force.workflow")
    if (name === "CODEOWNERS") forceRules.push("force.ownership")
    if (/\.(?:tf|tfvars)(?:\.json)?$/u.test(path)) forceRules.push("force.terraform")
    if (name === ".gitattributes") forceRules.push("force.attributes")
    if (manifests.test(name)) forceRules.push("force.manifest")
    const directory = path.slice(0, Math.max(0, path.lastIndexOf("/")))
    if (!lockfiles.has(name) && /(?:\.json|\.toml|\.yaml|\.yml|\.xml)$/u.test(name) && lockfileDirs.has(directory)) forceRules.push("force.adjacent-manifest")
    if (/^(?:Chart\.(?:yaml|lock)|values.*\.ya?ml)$/u.test(name) || helmRoots.some((root) => root === "" ? /^(?:Chart\.(?:yaml|lock)|values[^/]*\.ya?ml|(?:templates|charts|crds)\/.+)$/u.test(path) : below(path, root))) forceRules.push("force.helm")
    if (/^kustomization\.ya?ml$/u.test(name) || kubeRoots.some((root) => root === "" ? /^kustomization\.ya?ml$/u.test(path) : below(path, root)) || /(?:^|\/)(?:k8s|kubernetes)(?:\/|$)/u.test(path)) forceRules.push("force.kubernetes")
    const secret = lower === "agents.md" || lower === "review.md" || lower === ".env" || lower.startsWith(".env.") ||
      /(?:^|[._-])(secret|secrets|credential|credentials|token|private)(?:[._-]|$)/u.test(lower) || /\.(?:pem|key|p12|pfx|keystore|jks)$/u.test(lower) || ["id_rsa", "id_ed25519"].includes(lower) || path.split("/").some((part) => [".opencode", ".agents", ".claude", "runs"].includes(part))
    if (secret) return forceRules.length ? { kind: "incomplete", forceRules, noiseRules, incomplete: { path, reason: "security-policy" } }
      : { kind: "excluded", forceRules, noiseRules, exclusion: { path, reason: "security-policy", ruleId: "security.sensitive-input", source: "security", sourceSha: null } }
    if (/\.(?:ya?ml|json)$/u.test(name) && content !== undefined) {
      const bounded = content.slice(0, 65_536)
      if (/(?:^|\n)\s*apiVersion\s*:/u.test(bounded) && /(?:^|\n)\s*kind\s*:/u.test(bounded) || /"apiVersion"\s*:/u.test(bounded) && /"kind"\s*:/u.test(bounded)) forceRules.push("force.kubernetes")
    }
    if (path.split("/").some((part) => ["node_modules", "vendor", "vendors", "third_party"].includes(part))) noiseRules.push("noise.vendored")
    if (path.split("/").some((part) => ["dist", "build", "coverage", "generated", "__generated__"].includes(part)) || /\.(?:min\.(?:js|css)|map)$/u.test(name)) noiseRules.push("noise.generated")
    if (lockfiles.has(name) || /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/u.test(path)) noiseRules.push("noise.lockfile")
    for (const attribute of policy.attributes?.get(path) ?? []) noiseRules.push(`attribute.${attribute}`)
    if (forceRules.length || noiseRules.length === 0) return { kind: "admitted", forceRules: [...new Set(forceRules)], noiseRules }
    const ruleId = noiseRules[0]
    if (ruleId === undefined) return { kind: "admitted", forceRules, noiseRules }
    const attribute = ruleId.startsWith("attribute.")
    return { kind: "excluded", forceRules, noiseRules, exclusion: { path, reason: ruleId.includes("vendored") ? "vendored" : ruleId.includes("generated") ? "generated" : "noise", ruleId, source: attribute ? "base-attributes" : "registry", sourceSha: attribute ? policy.baseSha : null } }
  }
}

export function deriveSkip(input: { changedCount: number; admittedCount: number; incompleteCount: number; dueRechecks?: number }): z.infer<typeof skipSchema> | null {
  if (input.admittedCount || input.incompleteCount || input.dueRechecks) return null
  return { reason: input.changedCount === 0 ? "no-changes" : "all-paths-excluded" }
}

export function parseMigrationRoots(content: string | undefined): string[] {
  if (content === undefined) return []
  try {
    const parsed = z.object({ migrationRoots: z.array(z.string().refine(normalized)).max(128).optional() }).safeParse(JSON.parse(content))
    return parsed.success ? parsed.data.migrationRoots ?? [] : []
  } catch { return [] }
}
