import { expect, test } from "bun:test"
import { priceTableSchema, lookupModelPrice, modelRoutingSchema, resolveModelRouting } from "./model-routing"
import { createReviewFingerprint } from "./state"
import { fingerprintFixture } from "./fixtures/review-scope"

const env = { REVIEW_MODEL_PROVIDER_ID: "local", REVIEW_MODEL_BASE_URL: "https://EXAMPLE.invalid:443/v1/", REVIEW_MODEL_ID: "primary" }

test("routing normalizes one connection and selects verification and recheck together", () => {
  const routing = resolveModelRouting({ env: { ...env, REVIEW_VERIFICATION_MODEL_ID: " candidate " } })
  expect(routing.discovery).toMatchObject({ providerId: "local", endpoint: "https://example.invalid/v1", id: "primary" })
  expect(routing.verification.id).toBe("candidate")
  expect(routing.recheck).toEqual(routing.verification)
  expect(resolveModelRouting({ env }).verification.id).toBe("primary")
  for (const field of ["REVIEW_VERIFICATION_MODEL_PROVIDER_ID", "REVIEW_VERIFICATION_MODEL_BASE_URL", "REVIEW_VERIFICATION_MODEL_API_KEY", "REVIEW_RECHECK_MODEL_ID"]) {
    expect(() => resolveModelRouting({ env: { ...env, [field]: "override" } })).toThrow("unsupported")
  }
  for (const override of [{ providerId: "other" }, { endpoint: "https://other.invalid/v1" }, { apiKey: "secret" }]) {
    expect(modelRoutingSchema.safeParse({ ...routing, verification: { ...routing.verification, ...override } }).success).toBe(false)
  }
  expect(modelRoutingSchema.safeParse({ ...routing, recheck: { ...routing.recheck, id: "other" } }).success).toBe(false)
})

test("the optional provider ID defaults to openai-compatible with a stable fingerprint", () => {
  const defaults = resolveModelRouting({ env: { REVIEW_MODEL_BASE_URL: env.REVIEW_MODEL_BASE_URL, REVIEW_MODEL_ID: env.REVIEW_MODEL_ID } })
  const explicit = resolveModelRouting({ env: { ...env, REVIEW_MODEL_PROVIDER_ID: "openai-compatible" } })
  const blank = resolveModelRouting({ env: { ...env, REVIEW_MODEL_PROVIDER_ID: "  " } })
  expect(defaults).toEqual(explicit)
  expect(blank).toEqual(explicit)
  const fingerprint = (routing: typeof defaults) => createReviewFingerprint(fingerprintFixture({ routing }))
  expect(fingerprint(defaults)).toBe(fingerprint(explicit))
})

test("fingerprint v2 changes on phase configuration and stays stable on key-only changes", () => {
  const fingerprint = (values: typeof env & { REVIEW_MODEL_API_KEY?: string; REVIEW_VERIFICATION_MODEL_ID?: string }) =>
    createReviewFingerprint(fingerprintFixture({ routing: resolveModelRouting({ env: values }) }))
  expect(fingerprint({ ...env, REVIEW_MODEL_API_KEY: "first" })).toBe(fingerprint({ ...env, REVIEW_MODEL_API_KEY: "second" }))
  expect(fingerprint(env)).not.toBe(fingerprint({ ...env, REVIEW_VERIFICATION_MODEL_ID: "candidate" }))
  expect(fingerprint(env)).toBe(fingerprint({ ...env, REVIEW_MODEL_BASE_URL: "https://example.invalid/v1" }))
})

test("prices use the latest dated entry and never guess a missing model price", () => {
  const entry = { providerId: "local", modelId: "primary", currency: "USD" as const, endpoint:"http://localhost/v1", microUsdPerMillion:{uncachedInput:1000000,cacheRead:0,cacheWrite:0,visibleOutput:2000000,reasoningOutput:2000000}, basis: "test" }
  const table = { schemaVersion: 2 as const, entries: [{ ...entry, effectiveDate: "2026-01-01" }, { ...entry, effectiveDate: "2027-01-01", microUsdPerMillion:{...entry.microUsdPerMillion,uncachedInput:99000000} }] }
  expect(lookupModelPrice(table, entry, "2026-12-07")?.microUsdPerMillion.uncachedInput).toBe(1000000)
  expect(lookupModelPrice(table, { ...entry, modelId: "missing" }, "2026-12-07")).toBeNull()
})


test("price schema rejects merged prices, duplicate dates, and old versions",()=>{
 expect(priceTableSchema.safeParse({schemaVersion:1,entries:[]}).success).toBe(false)
 const entry={providerId:"local",modelId:"primary",endpoint:"http://localhost/v1",effectiveDate:"2026-01-01",currency:"USD",microUsdPerMillion:{uncachedInput:2,cacheRead:3,cacheWrite:5,visibleOutput:7,reasoningOutput:11},basis:"dated contract test"}
 expect(priceTableSchema.safeParse({schemaVersion:2,entries:[entry,entry]}).success).toBe(false)
 expect(priceTableSchema.safeParse({schemaVersion:2,entries:[{...entry,inputPerMillion:1}]}).success).toBe(false)
})
