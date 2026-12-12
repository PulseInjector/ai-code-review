import { z } from "zod"

export function normalizeCredentialFreeEndpoint(value: string): string {
  const url = new URL(value)
  if (
    !new Set(["https:", "http:"]).has(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("model endpoint must be a credential-free HTTP URL without query or fragment")
  }
  const path = url.pathname.replace(/\/+$/u, "")
  return `${url.origin.toLowerCase()}${path === "" ? "/" : path}`
}

const endpointSchema = z
  .url()
  .refine((value) => {
    try {
      normalizeCredentialFreeEndpoint(value)
      return true
    } catch {
      return false
    }
  }, "expected a credential-free HTTP(S) endpoint")
  .transform(normalizeCredentialFreeEndpoint)
const modelIdSchema = z.string().trim().min(1).max(256)
const providerIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)
export const DEFAULT_MODEL_PROVIDER_ID = "openai-compatible"
export const modelRouteTargetSchema = z.strictObject({
  providerId: providerIdSchema,
  endpoint: endpointSchema,
  id: modelIdSchema,
  parameters: z.strictObject({ kind: z.literal("sdk-default-v227") })
})
export const modelRoutingSchema = z
  .strictObject({
    version: z.literal("phase-routing-v1"),
    discovery: modelRouteTargetSchema,
    verification: modelRouteTargetSchema,
    recheck: modelRouteTargetSchema
  })
  .refine(
    (r) =>
      [r.verification, r.recheck].every(
        (route) => route.providerId === r.discovery.providerId && route.endpoint === r.discovery.endpoint
      ),
    "Segment 4 requires one provider and endpoint for every phase"
  )
  .refine((r) => r.recheck.id === r.verification.id, "rechecks must use the verification model")
export type ModelRouteTarget = z.infer<typeof modelRouteTargetSchema>
export type ModelRouting = z.infer<typeof modelRoutingSchema>
export type ModelConnection = { routing: ModelRouting; apiKey: string }

export function resolveModelRouting({ env }: { env: Readonly<Record<string, string | undefined>> }): ModelRouting {
  for (const phase of ["VERIFICATION", "RECHECK"]) {
    for (const field of ["PROVIDER_ID", "BASE_URL", "API_KEY", ...(phase === "RECHECK" ? ["ID"] : [])]) {
      if (env[`REVIEW_${phase}_MODEL_${field}`]?.trim())
        throw new Error("cross-provider, cross-endpoint, and separate recheck overrides are unsupported")
    }
  }
  const discovery = modelRouteTargetSchema.parse({
    providerId: env.REVIEW_MODEL_PROVIDER_ID?.trim() || DEFAULT_MODEL_PROVIDER_ID,
    endpoint: env.REVIEW_MODEL_BASE_URL,
    id: env.REVIEW_MODEL_ID,
    parameters: { kind: "sdk-default-v227" }
  })
  const verification = { ...discovery, id: env.REVIEW_VERIFICATION_MODEL_ID?.trim() || discovery.id }
  return modelRoutingSchema.parse({ version: "phase-routing-v1", discovery, verification, recheck: verification })
}

export const priceEntrySchema = z.strictObject({
  providerId: z.string().min(1).max(64),
  modelId: modelIdSchema,
  effectiveDate: z.iso.date(),
  currency: z.literal("USD"),
  endpoint: endpointSchema,
  microUsdPerMillion: z.strictObject({
    uncachedInput: z.int().nonnegative(),
    cacheRead: z.int().nonnegative(),
    cacheWrite: z.int().nonnegative(),
    visibleOutput: z.int().nonnegative(),
    reasoningOutput: z.int().nonnegative()
  }),
  basis: z.string().trim().min(1).max(500)
})
export const priceTableSchema = z
  .strictObject({ schemaVersion: z.literal(2), entries: z.array(priceEntrySchema) })
  .refine(
    (t) =>
      new Set(t.entries.map((e) => JSON.stringify([e.providerId, e.modelId, e.endpoint, e.effectiveDate]))).size ===
      t.entries.length,
    "conflicting dated price rows"
  )
export type PriceTable = z.infer<typeof priceTableSchema>
export function lookupModelPrice(
  table: PriceTable,
  model: { providerId: string; modelId: string; endpoint: string },
  asOfDate: string
) {
  return (
    table.entries
      .filter(
        (entry) =>
          entry.providerId === model.providerId &&
          entry.modelId === model.modelId &&
          entry.endpoint === model.endpoint &&
          entry.effectiveDate <= asOfDate
      )
      .sort((a, b) => b.effectiveDate.localeCompare(a.effectiveDate))[0] ?? null
  )
}
