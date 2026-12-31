import { readdir, readFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const production = (path: string) => path.startsWith("src/") && !/\.test\.ts$|^src\/(?:fixtures|smoke|verification)\//u.test(path)
const controller = new Set(["src/eval.ts", "src/eval-metrics.ts", "src/eval-contracts.ts", "src/eval-internal.ts", "src/eval-acceptance.ts", "src/eval-follow-up.ts", "src/eval-external.ts", "src/eval-locator.ts", "src/eval-external-pins.ts", "src/eval-service-context.ts", "src/eval-trace.ts"])
const pureEvaluationModules = ["src/eval-metrics.ts", "src/eval-contracts.ts", "src/eval-locator.ts", "src/eval-external-pins.ts", "src/eval-trace.ts"]

function tokens(source: string): { text: string; literal?: string }[] {
  const result: { text: string; literal?: string }[] = []
  const scanner = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/gu
  for (const match of source.matchAll(scanner)) {
    const text = match[0]
    if (text.startsWith("/*") || text.startsWith("//")) continue
    result.push({ text, ...(/^["']/u.test(text) ? { literal: text.slice(1, -1) } : {}) })
  }
  return result
}

export function checkSourceBoundary(path: string, source: string): string[] {
  if (!production(path)) return []
  const issues: string[] = [], imports = new Set(new Bun.Transpiler({ loader: "ts" }).scanImports(source).map(({ path }) => path))
  const stream = tokens(source)
  if (pureEvaluationModules.includes(path) && stream.some(t=>["Date", "fetch", "Bun", "process", "performance", "WebSocket", "XMLHttpRequest", "EventSource", "setTimeout", "setInterval"].includes(t.text))) issues.push(`${path}: pure evaluation modules cannot read clocks or ambient state`)

  for (let index = 0; index < stream.length; index++) {
    const token = stream[index]!
    if (token.text.startsWith("`") && token.text.includes("${") && /\b(?:import|require)\s*\(/u.test(token.text)) issues.push(`${path}: imports inside template expressions are forbidden`)
    if (token.text === "import" || token.text === "require") {
      if (stream[index + 1]?.text === "(") {
        const argument = stream[index + 2], close = stream[index + 3]
        if (argument?.literal === undefined || close?.text !== ")") issues.push(`${path}: non-literal ${token.text} is forbidden in production`)
        else imports.add(argument.literal)
      }
    }
    if (token.text === "from" && stream[index + 1]?.literal !== undefined) imports.add(stream[index + 1]!.literal!)
  }
  for (const specifier of imports) {
    if (pureEvaluationModules.includes(path) && /^(?:(?:node:)?(?:fs|http|https|http2|net|tls|dns|dgram|child_process)(?:\/|$)|bun(?:$|:)|.*eval-(?:internal|external|follow-up|acceptance|service-context)(?:\.[jt]s)?$|.*local-store(?:\.[jt]s)?$)/u.test(specifier)) issues.push(`${path}: pure evaluation modules cannot perform I/O or import adapters`)

    if (specifier.includes("\\")) { issues.push(`${path}: escaped import specifier is forbidden`); continue }
    if (/^(?:file|https?):/u.test(specifier)) { issues.push(`${path}: URL imports are forbidden in production`); continue }
    const target = (specifier.startsWith(".") || isAbsolute(specifier) ? relative(root, resolve(root, dirname(path), specifier)).replace(/\\/gu, "/") : specifier).replace(/\.[cm]?[jt]sx?$/u, "")
    if (target === "src/review-engine" && !["src/review.ts", "src/eval.ts"].includes(path)) issues.push(`${path}: review-engine is restricted to review.ts and eval.ts`)
    if (/^(?:(?:src\/)?fixtures|evals\/(?:labels|assertions))(?:\/|$)/u.test(target) && !["src/eval.ts", "src/eval-service-context.ts"].includes(path)) issues.push(`${path}: controller-only fixtures or truth labels`)
    if (/^src\/eval(?:-[a-z-]+)?$/u.test(target) && !controller.has(path) && !(path === "src/cli.ts" && target === "src/eval")) issues.push(`${path}: evaluation modules cannot enter production`)
    if (target === "src/local-store" && !["src/cli.ts", "src/eval.ts", "src/eval-acceptance.ts", "src/eval-service-context.ts"].includes(path)) issues.push(`${path}: local history belongs to CLI and eval controllers`)
    if (path === "src/review-engine.ts" && /^(?:src\/(?:github|pr-review|publish|comment|local-store|eval)|evals\/)/u.test(target)) issues.push(`${path}: engine cannot perform GitHub or history I/O`)
  }
  return issues
}

export async function checkBoundaries() {
  const entries = await readdir(join(root, "src"), { recursive: true, withFileTypes: true })
  const results = await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".ts")).map(async (entry) => {
    const path = relative(root, join(entry.parentPath, entry.name)).replace(/\\/gu, "/")
    return checkSourceBoundary(path, await readFile(join(entry.parentPath, entry.name), "utf8"))
  }))
  return results.flat()
}
if (import.meta.main) {
  const issues = await checkBoundaries()
  if (issues.length) { console.error(issues.join("\n")); process.exitCode = 1 }
}
