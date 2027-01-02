import { z } from "zod"
import { codeReferenceSchema, relativePathSchema, snapshotSchema } from "./contracts"
import { commentIdSchema, digestSchema, gitShaSchema, instantSchema, serviceSourceIdSchema, type Sha256 } from "./identity"

export { generationIdSchema, findingIdSchema } from "./identity"
import { generationIdSchema, findingIdSchema } from "./identity"
export const findingNumberSchema = z.number().int().positive().safe().max(Number.MAX_SAFE_INTEGER)
export const feedbackReasonSchema = z.string().trim().min(1).refine((text) => Array.from(text).length <= 240 && !/[\r\n\u2028\u2029]/u.test(text), "reason requires 1 to 240 code points on one line")

export const feedbackCursorSchema = z.strictObject({
  commentId: commentIdSchema,
  updatedAt: instantSchema,
  bodyDigest: digestSchema,
})

const detailedEvidenceSchema = z.strictObject({
  snapshot: snapshotSchema,
  reference: codeReferenceSchema,
  summary: z.string().trim().min(1).max(2_000),
})
const { excerpt: _excerptSchema, ...referenceShape } = codeReferenceSchema.shape
export const findingEvidenceSchema = z.union([detailedEvidenceSchema, z.strictObject({
  snapshot: snapshotSchema,
  reference: z.strictObject(referenceShape).refine((reference) => reference.endLine >= reference.startLine, "endLine must be at least startLine"),
  summary: z.string().trim().min(1).max(240),
  detailsDigest: digestSchema,
  findingId: findingIdSchema,
  reason: z.enum(["closed-retention", "comment-capacity"]),
})])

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
  z.strictObject({ state: z.literal("open"), deferredBy: feedbackCursorSchema.nullable(),
    deferredSource: z.strictObject({ kind: z.literal("manual"), commentId: commentIdSchema, updatedAt: instantSchema, bodyDigest: digestSchema,
      actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100), permission: z.enum(["write", "admin"]),
      appliedAt: instantSchema, command: z.literal("defer"), reason: feedbackReasonSchema }).optional() }),
  z.strictObject({ state: z.literal("closed"), closedAt: instantSchema, reason: closureReasonSchema,
    source: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("code-fixed"), evidence: findingEvidenceSchema }),
      z.strictObject({ kind: z.literal("manual"), commentId: commentIdSchema, updatedAt: instantSchema,
        bodyDigest: digestSchema, actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100),
        permission: z.enum(["write", "admin"]), appliedAt: instantSchema, command: z.string().min(1).max(32), reason: feedbackReasonSchema }),
      z.strictObject({ kind: z.literal("duplicate"), targetId: findingIdSchema, commentId: commentIdSchema,
        updatedAt: instantSchema, bodyDigest: digestSchema, actorId: z.string().regex(/^[1-9][0-9]{0,19}$/),
        actorLogin: z.string().min(1).max(100), permission: z.enum(["write", "admin"]), appliedAt: instantSchema,
        reason: feedbackReasonSchema }),
    ]),
  }),
])

export const externalBindingSchema = z.strictObject({
  bundleDigest: digestSchema,
  integrationPath: relativePathSchema,
  sourceIds: z.array(serviceSourceIdSchema).min(1).max(32)
    .refine((ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id), "expected sorted, unique source IDs"),
})

export const findingSchema = z.strictObject({
  id: findingIdSchema,
  generation: generationIdSchema,
  rootCause: z.string().trim().min(1).max(2_000),
  path: relativePathSchema,
  symbol: z.string().trim().min(1).max(256).nullable(),
  firstFoundHead: gitShaSchema,
  externalBinding: externalBindingSchema.optional(),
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
  independentLocalProof: z.literal("local-code-removed").optional(),
}).refine(({ code, independentLocalProof }) => independentLocalProof === undefined || code.kind === "addressed", "independent local proof requires an addressed verdict").refine(({ code }) => code.kind === "unknown" || !("detailsDigest" in code.evidence), "new conclusive rechecks require full source evidence")
export type ValidatedRecheck = z.infer<typeof validatedRecheckSchema>


export type Finding = z.infer<typeof findingSchema>
export const isCurrentExternalBinding = (finding: Finding, serviceContextDigest: Sha256 | null): boolean =>
  finding.externalBinding === undefined || finding.externalBinding.bundleDigest === serviceContextDigest

export const feedbackEventSchema = z.discriminatedUnion("command", [
  z.strictObject({ command: z.enum(["false-positive", "expected", "accept-risk", "defer", "reopen"]), findingId: findingIdSchema,
    generation: generationIdSchema, commentId: commentIdSchema, updatedAt: instantSchema, bodyDigest: digestSchema,
    actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100),
    permission: z.enum(["write", "admin"]), permissionUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    appliedAt: instantSchema, reason: feedbackReasonSchema }),
  z.strictObject({ command: z.literal("duplicate-of"), findingId: findingIdSchema, generation: generationIdSchema,
    targetId: findingIdSchema, commentId: commentIdSchema, updatedAt: instantSchema, bodyDigest: digestSchema,
    actorId: z.string().regex(/^[1-9][0-9]{0,19}$/), actorLogin: z.string().min(1).max(100),
    permission: z.enum(["write", "admin"]), permissionUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    appliedAt: instantSchema, reason: feedbackReasonSchema }),
]).superRefine((event, ctx) => {
  if (event.actorId !== event.permissionUserId) ctx.addIssue({ code: "custom", message: "feedback permission must be bound to its actor ID" })
})
