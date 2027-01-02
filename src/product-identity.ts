import { SPECIALISTS } from "./orchestration"
import { hashJson } from "./canonical-json"
import { createHash } from "node:crypto"
import { readFile, readdir, realpath } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { digestSchema, gitShaSchema, type GitSha, type Sha256 } from "./identity"

const sourceDirectory = fileURLToPath(new URL(".", import.meta.url))

export function isProductSource(path: string): boolean {
  return (
    path.endsWith(".ts") &&
    !/\.test\.ts$|^(?:fixtures|smoke|verification)\/|^eval(?:-[a-z-]+)?\.ts$|^runtime\/(?:test-provider|scripted-provider-driver)\.ts$/u.test(
      path
    )
  )
}
async function hashFiles(directory: string, paths: string[], signal?: AbortSignal): Promise<Sha256> {
  const hash = createHash("sha256")
  for (const path of paths.sort()) {
    signal?.throwIfAborted()
    hash
      .update(path)
      .update("\0")
      .update(await readFile(join(directory, path), { signal }))
      .update("\0")
  }
  return digestSchema.parse(hash.digest("hex"))
}
export async function hashProductSources(signal?: AbortSignal, directory = sourceDirectory): Promise<Sha256> {
  return hashFiles(directory, (await readdir(directory, { recursive: true })).filter(isProductSource), signal)
}
export async function hashEvaluationRegistry(
  signal?: AbortSignal,
  directory = join(sourceDirectory, "..")
): Promise<Sha256> {
  const paths = (await readdir(join(directory, "src"), { recursive: true }))
    .filter(p => !p.endsWith(".test.ts") && (/^eval(?:-[a-z-]+)?\.ts$/u.test(p) || p === "fixtures/java-eval.ts" || p === "fixtures/service-context-eval.ts"))
    .map(p => `src/${p}`)
  for (const folder of ["evals", "fixtures/java-eval", "fixtures/service-context"]) {
    for (const entry of await readdir(join(directory, folder), { recursive: true, withFileTypes: true })) {
      const relative = join(folder, resolve(entry.parentPath, entry.name).slice(resolve(directory, folder).length + 1))
      if (entry.isFile() && (folder !== "evals" || /^(?:evals\/(?:cases|follow-ups)\.json|evals\/configs\/|evals\/labels\/(?:dev|service-context\/development)\/)/u.test(relative))) paths.push(relative)
    }
  }
  paths.push("package.json", "bun.lock", "scripts/check-boundaries.ts", "review.config.json", "scripts/pack-service-context.ts")
  return hashFiles(directory, paths, signal)
}

export async function hashPromptTemplates(
  signal?: AbortSignal
): Promise<{ discoverPrompt: Sha256; verifyPrompt: Sha256 }> {
  const [discover, verify, recheck] = await Promise.all([
    readFile(join(sourceDirectory, "../prompts/discover.md"), { signal }),
    readFile(join(sourceDirectory, "../prompts/verify.md"), { signal }),
    readFile(join(sourceDirectory, "../prompts/recheck.md"), { signal })
  ])
  return {
    discoverPrompt: digestSchema.parse(
      createHash("sha256")
        .update(discover)
        .update("\0")
        .update(await hashSpecialistRegistry(signal))
        .digest("hex")
    ),
    verifyPrompt: digestSchema.parse(createHash("sha256").update(verify).update("\0").update(recheck).digest("hex"))
  }
}

export async function hashSpecialistRegistry(signal?: AbortSignal): Promise<Sha256> {
  const registry = await Promise.all(
    SPECIALISTS.map(async (spec) => ({
      ...spec,
      digest: createHash("sha256")
        .update(await readFile(join(sourceDirectory, "../prompts", spec.prompt), { signal }))
        .digest("hex")
    }))
  )
  return hashJson(registry)
}

export async function readProductCommit(): Promise<GitSha> {
  const configured = process.env.REVIEW_PRODUCT_COMMIT
  if (configured !== undefined && configured !== "") return gitShaSchema.parse(configured)
  const result = Bun.spawnSync(["git", "-C", sourceDirectory, "rev-parse", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0"
    }
  })
  if (result.exitCode !== 0) throw new Error("the fixed product commit is unavailable")
  return gitShaSchema.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.stdout).trim())
}

export async function readProductIdentity(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ productCommit: GitSha; programHash: Sha256 }> {
  const commit = gitShaSchema.safeParse(env.REVIEW_PRODUCT_COMMIT)
  if (
    !commit.success ||
    env.GITHUB_ACTION_PATH === undefined ||
    !isAbsolute(env.GITHUB_ACTION_PATH) ||
    env.REVIEW_PRODUCT_DIRECTORY === undefined ||
    !isAbsolute(env.REVIEW_PRODUCT_DIRECTORY)
  )
    throw new Error("publication requires a fixed Action commit and installed product directory")
  const [action, configured, installed] = await Promise.all([
    realpath(resolve(env.GITHUB_ACTION_PATH)),
    realpath(resolve(env.REVIEW_PRODUCT_DIRECTORY)),
    realpath(join(sourceDirectory, ".."))
  ])
  if (action !== installed || configured !== installed)
    throw new Error("the Action context differs from the installed product directory")
  return { productCommit: commit.data, programHash: await hashProductSources() }
}
