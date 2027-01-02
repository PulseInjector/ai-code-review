import { BUDGET_POLICY_VERSION } from "../budget-policy"
import { resolveModelRouting } from "../model-routing"
import type { Snapshot } from "../contracts"
import { digestSchema } from "../identity"
import { createReviewFingerprint, selectReviewScope, type ReviewFingerprintInput } from "../state"

export function fingerprintFixture(overrides: Partial<ReviewFingerprintInput> = {}): ReviewFingerprintInput {
  return {
    productSourceDigest: digestSchema.parse("b".repeat(64)), sdkVersion: "2.2.7", fingerprintVersion: 4, orchestration: { kind: "monolithic" },
    routing: resolveModelRouting({ env: { REVIEW_MODEL_PROVIDER_ID: "openai", REVIEW_MODEL_BASE_URL: "https://example.invalid/v1", REVIEW_MODEL_ID: "gpt-test" } }), discoverPromptDigest: digestSchema.parse("c".repeat(64)),
    verifyPromptDigest: digestSchema.parse("d".repeat(64)), baseRulesDigest: null, serviceContextDigest: null,
    limits: { maxChangedFiles: 50, maxPatchBytes: 262_144, maxSnapshotBytes: 8_388_608 },
    budgetPolicyVersion: BUDGET_POLICY_VERSION, effectiveReviewMs: 600_000, ...overrides,
  }
}

export function scopeFixture(snapshot: Snapshot, fingerprint = createReviewFingerprint(fingerprintFixture())) {
  return selectReviewScope({ ...snapshot, checkpoint: null, rebuildReceiptPresent: false,
    historyAvailable: false, checkpointIsAncestor: false, reviewFingerprint: fingerprint })
}
