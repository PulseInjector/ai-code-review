import { BUDGET_POLICY_VERSION } from "./budget-policy"
import { modelRoutingSchema } from "./model-routing"
import { z } from "zod"
import { digestSchema, gitShaSchema } from "./identity"

export const scopeFallbackReasonSchema = z.enum([
  "state-rebuilt", "no-checkpoint", "config-changed", "base-changed", "merge-base-changed",
  "history-missing", "non-ancestor",
])

export const reviewFingerprintInputSchema = z.strictObject({
  productSourceDigest: digestSchema,
  sdkVersion: z.literal("2.2.7"),
  fingerprintVersion: z.literal(4),
  routing: modelRoutingSchema,
  orchestration: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("monolithic") }),
    z.strictObject({ kind: z.literal("tiered-specialists"), classifierVersion: z.literal("scope-v1"), registryDigest: digestSchema }),
    z.strictObject({ kind: z.literal("forced-specialists"), registryDigest: digestSchema }),
  ]),
  discoverPromptDigest: digestSchema,
  verifyPromptDigest: digestSchema,
  baseRulesDigest: digestSchema.nullable(),
  serviceContextDigest: digestSchema.nullable(),
  limits: z.strictObject({ maxChangedFiles: z.int().nonnegative(), maxPatchBytes: z.int().nonnegative(), maxSnapshotBytes: z.int().nonnegative() }),
  budgetPolicyVersion: z.literal(BUDGET_POLICY_VERSION),
  effectiveReviewMs: z.literal(600_000),
})
export type ReviewFingerprintInput = z.infer<typeof reviewFingerprintInputSchema>

export const reviewScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("incremental"), fromSha: gitShaSchema, toSha: gitShaSchema,
    priorCheckpointHead: gitShaSchema, reviewFingerprint: digestSchema, fallbackReason: z.null(), diagnostics: z.array(scopeFallbackReasonSchema) }),
  z.strictObject({ kind: z.literal("full"), fromSha: gitShaSchema, toSha: gitShaSchema,
    priorCheckpointHead: gitShaSchema.nullable(), reviewFingerprint: digestSchema, fallbackReason: scopeFallbackReasonSchema, diagnostics: z.array(scopeFallbackReasonSchema) }),
])
export type ReviewScope = z.infer<typeof reviewScopeSchema>
