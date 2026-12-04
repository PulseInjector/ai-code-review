import { z } from "zod"
import { codeReferenceSchema, relativePathSchema, snapshotSchema } from "./contracts"
import { commentIdSchema, digestSchema, gitShaSchema, instantSchema } from "./identity"

export const generationIdSchema = z.string().regex(/^G[0-9a-f]{64}$/).brand<"GenerationId">()
export const findingIdSchema = z.string().regex(/^G[0-9a-f]{64}-[1-9][0-9]*$/).brand<"FindingId">()
export const findingNumberSchema = z.number().int().positive().safe().max(Number.MAX_SAFE_INTEGER)
export const feedbackCursorSchema = z.strictObject({
  commentId: commentIdSchema,
  updatedAt: instantSchema,
  bodyDigest: digestSchema,
})

export const findingEvidenceSchema = z.strictObject({
  snapshot: snapshotSchema,
  reference: codeReferenceSchema,
  summary: z.string().trim().min(1).max(2_000),
})

export const codeAssessmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("persists"), evidence: findingEvidenceSchema }),
  z.strictObject({ kind: z.literal("addressed"), evidence: findingEvidenceSchema }),
  z.strictObject({
    kind: z.literal("unknown"),
    attemptedSnapshot: snapshotSchema,
    reason: z.string().trim().min(1).max(2_000),
    lastConclusive: findingEvidenceSchema.nullable(),
    notRun: z.boolean(),
  }),
])

export const closureReasonSchema = z.enum(["code-fixed", "false-positive", "expected", "accepted-risk", "duplicate"])
export const trackingStateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("open"), deferredBy: feedbackCursorSchema.nullable() }),
  z.strictObject({ state: z.literal("closed"), closedAt: instantSchema, reason: closureReasonSchema,
    source: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("code-fixed"), evidence: findingEvidenceSchema }),
      z.strictObject({ kind: z.literal("manual"), commentId: commentIdSchema, updatedAt: instantSchema,
        bodyDigest: digestSchema, actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100),
        permission: z.enum(["write", "admin"]), appliedAt: instantSchema, command: z.string().min(1).max(32), reason: z.string().min(1).max(240) }),
      z.strictObject({ kind: z.literal("duplicate"), targetId: findingIdSchema, commentId: commentIdSchema,
        updatedAt: instantSchema, bodyDigest: digestSchema, actorId: z.string().regex(/^[1-9][0-9]{0,19}$/),
        actorLogin: z.string().min(1).max(100), permission: z.enum(["write", "admin"]), appliedAt: instantSchema,
        reason: z.string().min(1).max(240) }),
    ]),
  }),
])

export const findingSchema = z.strictObject({
  id: findingIdSchema,
  generation: generationIdSchema,
  rootCause: z.string().trim().min(1).max(2_000),
  path: relativePathSchema,
  symbol: z.string().trim().min(1).max(256).nullable(),
  firstFoundHead: gitShaSchema,
  trackingRevision: z.number().int().nonnegative().safe(),
  lastRecheckedAt: instantSchema.nullable().default(null),
  feedbackCursor: feedbackCursorSchema.nullable(),
  tracking: trackingStateSchema,
  code: codeAssessmentSchema,
  evidence: findingEvidenceSchema,
})

export const validatedRecheckSchema = z.strictObject({
  findingId: findingIdSchema, trackingRevision: z.number().int().nonnegative().safe(), snapshot: snapshotSchema,
  code: codeAssessmentSchema,
})
export type ValidatedRecheck = z.infer<typeof validatedRecheckSchema>


export type Finding = z.infer<typeof findingSchema>
