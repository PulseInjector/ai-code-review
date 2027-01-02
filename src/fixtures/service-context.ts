import { hashJson, hashText } from "../canonical-json"
import { repositoryNameSchema } from "../identity"
import { serviceContextSchema } from "../service-context"

export function serviceContextFixture(texts: Record<string, string> = { orders: "Upstream returns an empty order list.\n" }) {
  const sources = Object.entries(texts).map(([sourceId, text]) => ({
    sourceId, service: sourceId, repository: repositoryNameSchema.parse("example/" + sourceId),
    commitSha: "a".repeat(40), path: "api.txt", sha256: hashText(text), text,
  }))
  const body = { schemaVersion: 1, service: "billing", sources, contracts: [], edges: [] }
  return serviceContextSchema.parse({ ...body, bundleDigest: hashJson(body) })
}
