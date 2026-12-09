import type { ReviewInput } from "./context"
import { executeReview, type ReviewRun, type SharedEngineOptions, type VerifiedReviewHooks } from "./review-engine"

export type { ReviewRun }
export type ReviewOptions = SharedEngineOptions & VerifiedReviewHooks

export async function runReview(input: ReviewInput, options: ReviewOptions = {}): Promise<ReviewRun> {
  const outcome = await executeReview({ purpose: "verified-review", input, options, hooks: options })
  return outcome.run
}
