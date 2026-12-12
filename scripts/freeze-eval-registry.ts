import { hashEvaluationRegistry, hashProductSources, hashPromptTemplates } from "../src/product-identity"
import { hashJson } from "../src/canonical-json"
import { resolveModelRouting } from "../src/model-routing"
import { evalConfigSchema, variantsSchema, factors } from "../src/eval-contracts"
import { z } from "zod"

// Run before an experiment, commit the registry, and never refresh it from outcomes.
const config = evalConfigSchema.parse(await Bun.file("evals/configs/baseline.json").json())
const prompts = await hashPromptTemplates()
const routing = resolveModelRouting({
  env: { REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "http://localhost/v1", REVIEW_MODEL_ID: "model" }
})
const registry = {
  schemaVersion: 1,
  evaluatorDigest: await hashEvaluationRegistry(),
  variants: variantsSchema.parse({
    code: [await hashProductSources()],
    "discovery-prompt": [prompts.discoverPrompt],
    "verification-prompt": [prompts.verifyPrompt],
    routing: [hashJson(routing)],
    "discovery-policy": [hashJson(config.discovery)],
    "verification-policy": [hashJson("verified"), hashJson("discovery-only")]
  })
}
if (process.env.REVIEW_MODEL_BASE_URL && process.env.REVIEW_MODEL_ID)
  registry.variants.routing.push(hashJson(resolveModelRouting({ env: process.env })))
registry.variants["discovery-policy"].push(
  hashJson({ kind: "forced-specialists" }),
  hashJson({ kind: "tiered-specialists", classifierVersion: "scope-v1" })
)
const existing = (await Bun.file("evals/registry.json").exists())
  ? z.object({ variants: variantsSchema }).parse(await Bun.file("evals/registry.json").json())
  : null
if (existing)
  for (const key of factors)
    registry.variants[key] = [...new Set([...existing.variants[key], ...registry.variants[key]])].sort()
await Bun.write("evals/registry.json", JSON.stringify(registry, null, 2) + "\n")
