import { z } from "zod"
import { digestSchema, gitShaSchema } from "./identity"

export const scopeFallbackReasonSchema = z.enum([
  "state-rebuilt", "no-checkpoint", "config-changed", "base-changed", "merge-base-changed",
  "history-missing", "non-ancestor",
])

export const reviewFingerprintInputSchema = z.strictObject({
  productSourceDigest: digestSchema,
  sdkVersion: z.string().min(1).max(128),
  providerId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  endpoint: z.string().url(),
  modelId: z.string().trim().min(1).max(256),
  discoverPromptDigest: digestSchema,
  verifyPromptDigest: digestSchema,
  baseRulesDigest: digestSchema.nullable(),
  limits: z.strictObject({ maxChangedFiles: z.int().nonnegative(), maxPatchBytes: z.int().nonnegative(), maxSnapshotBytes: z.int().nonnegative() }),
  budgetPolicyVersion: z.enum(["segment-2-budget-v1", "segment-3-budget-v1"]),
  effectiveReviewMs: z.int().positive(),
})
export type ReviewFingerprintInput = z.infer<typeof reviewFingerprintInputSchema>

export const reviewScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("incremental"), fromSha: gitShaSchema, toSha: gitShaSchema,
    priorCheckpointHead: gitShaSchema, reviewFingerprint: digestSchema, fallbackReason: z.null(), diagnostics: z.array(scopeFallbackReasonSchema) }),
  z.strictObject({ kind: z.literal("full"), fromSha: gitShaSchema, toSha: gitShaSchema,
    priorCheckpointHead: gitShaSchema.nullable(), reviewFingerprint: digestSchema, fallbackReason: scopeFallbackReasonSchema, diagnostics: z.array(scopeFallbackReasonSchema) }),
])
export type ReviewScope = z.infer<typeof reviewScopeSchema>
