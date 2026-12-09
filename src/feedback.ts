import { z } from "zod"
import { commentIdSchema, findingIdSchema, instantSchema } from "./identity"
import { feedbackEventSchema, feedbackReasonSchema, type Finding } from "./finding"
import { hashText, compareInstants } from "./canonical-json"

export const feedbackCommentSchema = z.strictObject({
  id: commentIdSchema, updatedAt: instantSchema, body: z.string(),
  authorId: z.string().regex(/^[1-9][0-9]{0,19}$/), authorLogin: z.string().min(1).max(100),
})
export type FeedbackComment = z.infer<typeof feedbackCommentSchema>
export const permissionSchema = z.strictObject({ userId: z.string().regex(/^[1-9][0-9]{0,19}$/), permission: z.enum(["admin", "write", "read", "none"]) })
export type EffectivePermission = z.infer<typeof permissionSchema>
export const feedbackRejectionSchema = z.strictObject({ commentId: commentIdSchema, reason: z.string().min(1).max(500) })
export const feedbackProcessingSchema = z.strictObject({
  events: z.array(feedbackEventSchema), rejections: z.array(feedbackRejectionSchema),
})
export type FeedbackProcessing = z.infer<typeof feedbackProcessingSchema>
export const emptyFeedback = (): FeedbackProcessing => ({ events: [], rejections: [] })

export function isReviewTriggerCommand(body: string): boolean {
  return /^\/ai-review(?:[ \t]+run)?$/u.test(body.trim())
}

export function parseFeedback(body: string) {
  if ((body.match(/\/ai-review\b/gu) ?? []).length !== 1) return null
  const match = /^\/ai-review (G[0-9a-f]{64}-[1-9][0-9]*) (false-positive|expected|accept-risk|defer|reopen|duplicate-of) ([^\r\n]+)$/u.exec(body.trim())
  if (!match) return null
  const [, rawId, command, tail] = match
  const id = findingIdSchema.safeParse(rawId)
  if (!id.success) return null
  if (command === "duplicate-of") {
    const split = /^(G[0-9a-f]{64}-[1-9][0-9]*) (.+)$/u.exec(tail!)
    const target = findingIdSchema.safeParse(split?.[1])
    const reason = feedbackReasonSchema.safeParse(split?.[2])
    if (!target.success || !reason.success) return null
    return { findingId: id.data, command, targetId: target.data, reason: reason.data } as const
  }
  const reason = feedbackReasonSchema.safeParse(tail)
  if (!reason.success || !["false-positive", "expected", "accept-risk", "defer", "reopen"].includes(command!)) return null
  const parsedCommand = z.enum(["false-positive", "expected", "accept-risk", "defer", "reopen"]).parse(command)
  return { findingId: id.data, command: parsedCommand, reason: reason.data }
}

export async function collectFeedback(input: {
  comments: readonly FeedbackComment[]
  findings: readonly Finding[]
  appliedAt: string
  readPermission: (comment: FeedbackComment) => Promise<EffectivePermission>
}): Promise<FeedbackProcessing> {
  const result = emptyFeedback()
  const seen = new Set<string>()
  const comments = [...input.comments].sort((left, right) => compareInstants(left.updatedAt, right.updatedAt) ||
    (BigInt(left.id) < BigInt(right.id) ? -1 : BigInt(left.id) > BigInt(right.id) ? 1 : 0) || hashText(left.body).localeCompare(hashText(right.body)))
  for (const comment of comments) {
    if (!comment.body.includes("/ai-review") || isReviewTriggerCommand(comment.body)) continue
    const version = JSON.stringify([comment.id, comment.updatedAt, hashText(comment.body)])
    if (seen.has(version)) continue
    seen.add(version)
    const reject = (reason: string) => result.rejections.push({ commentId: comment.id, reason })
    const command = parseFeedback(comment.body)
    if (!command) { reject("The comment is not one complete feedback command with a valid reason."); continue }
    const finding = input.findings.find(({ id }) => id === command.findingId)
    if (!finding) { reject("The finding is not in the current generation."); continue }
    const digest = hashText(comment.body)
    const cursor = finding.feedbackCursor
    if (cursor?.commentId === comment.id && compareInstants(cursor.updatedAt, comment.updatedAt) === 0 && cursor.bodyDigest !== digest ||
      comments.some((other) => other.id === comment.id && compareInstants(other.updatedAt, comment.updatedAt) === 0 && hashText(other.body) !== digest)) {
      reject("Conflicting bodies have the same comment ID and update time."); continue
    }
    if (cursor && (compareInstants(comment.updatedAt, cursor.updatedAt) < 0 || compareInstants(comment.updatedAt, cursor.updatedAt) === 0 &&
      (BigInt(comment.id) < BigInt(cursor.commentId) || comment.id === cursor.commentId && digest === cursor.bodyDigest))) continue
    const permission = permissionSchema.parse(await input.readPermission(comment))
    if (permission.userId !== comment.authorId || permission.permission !== "write" && permission.permission !== "admin") {
      reject("The actor does not have verified write or admin permission."); continue
    }
    result.events.push(feedbackEventSchema.parse({ ...command, generation: finding.generation, commentId: comment.id,
      updatedAt: comment.updatedAt, bodyDigest: digest, actorId: comment.authorId, actorLogin: comment.authorLogin,
      permission: permission.permission, permissionUserId: permission.userId, appliedAt: input.appliedAt }))
  }
  return result
}
