import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { hashJson } from "./canonical-json"
import { createFinding, findingIdSchema, generationIdSchema } from "./state"
import { followUpTaskSchema } from "./eval-contracts"
import { z } from "zod"

export const priorCardSchema = z.strictObject({
  familyId: z.string(),
  rootId: z.string(),
  reference: z.strictObject({
    side: z.literal("head"),
    path: z.string(),
    startLine: z.int().positive(),
    endLine: z.int().positive(),
    excerpt: z.string()
  }),
  rootCause: z.string(),
  trigger: z.string(),
  consequence: z.string(),
  adjudicationDigest: z.string(),
  targets: z
    .array(z.strictObject({ caseId: z.string(), headSha: z.string(), actual: z.enum(["persists", "addressed"]) }))
    .length(2)
})
export async function readFollowUpTasks(input: {
  familyId: string
  caseId: string
  baseSha: string
  defectSha: string
  persistSha: string
  headSha: string
}) {
  if (!input.caseId.endsWith(":defect") && !input.caseId.endsWith(":fix")) return []
  const cards = z
    .strictObject({ schemaVersion: z.literal(1), cards: z.array(priorCardSchema) })
    .parse(JSON.parse(await readFile(join(import.meta.dir, "../evals/follow-ups.json"), "utf8")))
    .cards.filter((c) => c.familyId === input.familyId)
  return cards.map(card => {
    const task=followUpFromCard(card,input)
    const expected=input.caseId.endsWith(":fix") ? input.headSha : input.persistSha
    if(task.headSha !== expected || task.headSha === input.defectSha) throw new Error("follow-up target must bind the distinct later fixture snapshot")
    return task
  })
}
export function followUpFromCard(card: z.infer<typeof priorCardSchema>, input: { familyId: string; caseId: string; baseSha: string; defectSha: string; headSha: string }) {
    const index = 0
    const target = card.targets.find((t) => t.caseId === input.caseId)
    if (!target) throw new Error("follow-up truth does not bind the fixed later snapshot")
    const generation = generationIdSchema.parse(`G${hashJson({ familyId: card.familyId, reference: card.reference, rootCause: card.rootCause, trigger: card.trigger, consequence: card.consequence })}`),
      reference = card.reference
    const prior = createFinding({
      id: findingIdSchema.parse(`${generation}-${index + 1}`),
      generation,
      snapshot: { baseSha: input.baseSha, headSha: input.defectSha, mergeBaseSha: input.baseSha },
      issue: {
        candidate: {
          id: `C-${index + 1}`,
          changeLocation: reference,
          citations: [reference],
          rootCause: card.rootCause,
          trigger: card.trigger,
          consequence: card.consequence
        },
        verification: {
          candidateId: `C-${index + 1}`,
          decision: "keep",
          reason: "Fixed prior finding, independently recorded before the follow-up.",
          evidence: [reference]
        }
      }
    })
    return followUpTaskSchema.parse({
      taskId: hashJson({ caseId: input.caseId, prior: prior.id }),
      baseSha: input.defectSha,
      headSha: target.headSha,
      actual: target.actual,
      adjudicationDigest: hashJson({ source: card.adjudicationDigest, target }),
      prior
    })
}
