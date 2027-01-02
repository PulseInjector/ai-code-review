import { expect, test } from "bun:test"
import { canonicalJson, hashJson, hashText } from "./canonical-json"
import { parseServiceContext, serviceContextByteLimit, serviceContextSchema } from "./service-context"

import { repositoryNameSchema } from "./identity"

const text = "\uFEFFendpoint: 雪\r\nstatus: 200\n"
const source = { sourceId: "orders-api", service: "orders", repository: repositoryNameSchema.parse("example/orders"), commitSha: "a".repeat(40), path: "api.yaml", text, sha256: hashText(text) }
const body = { schemaVersion: 1 as const, service: "billing", sources: [source],
  contracts: [{ id: "orders-api", sourceId: source.sourceId, startLine: 1, endLine: 2 }],
  edges: [{ id: "billing-orders", from: "billing", to: "orders", sourceId: source.sourceId, startLine: 1, endLine: 1 }] }
const bundle = (value: typeof body) => ({ ...value, bundleDigest: hashJson(value) })

test("service context verifies exact source bytes and canonical bundle content", () => {
  const valid = bundle(body)
  const bytes = Buffer.from(canonicalJson(valid))
  expect(parseServiceContext(bytes)).toEqual(valid)
  expect(parseServiceContext(Buffer.concat([bytes, Buffer.alloc(serviceContextByteLimit - bytes.length, 32)]))).toEqual(valid)
  expect(() => parseServiceContext(Buffer.concat([bytes, Buffer.alloc(serviceContextByteLimit - bytes.length + 1, 32)]))).toThrow()
  expect(() => parseServiceContext(Buffer.from([0xc3, 0x28]))).toThrow()
  expect(() => parseServiceContext(Buffer.concat([bytes, Buffer.from([0])]))).toThrow()
  expect(serviceContextSchema.safeParse({ ...valid, extra: true }).success).toBe(false)
  expect(serviceContextSchema.safeParse({ ...valid, bundleDigest: hashText("wrong") }).success).toBe(false)
})

test("service context rejects duplicate, dangling, invalid and oversized entries", () => {
  for (const invalid of [
    { ...body, sources: [source, source] },
    { ...body, sources: [{ ...source, sourceId: "ORDERS-API" }] },
    { ...body, sources: [{ ...source, path: "../api.yaml" }] },
    { ...body, sources: [{ ...source, text: "a\0b", sha256: hashText("a\0b") }] },
    { ...body, sources: [{ ...source, text: "\ud800", sha256: hashText("\ud800") }] },
    { ...body, sources: [{ ...source, text: "雪".repeat(10_923), sha256: hashText("雪".repeat(10_923)) }] },
    { ...body, sources: [{ ...source, text: "tampered" }] },
    { ...body, contracts: [body.contracts[0]!, body.contracts[0]!] },
    { ...body, contracts: [{ ...body.contracts[0]!, sourceId: "missing" }] },
    { ...body, contracts: [{ ...body.contracts[0]!, endLine: 3 }] },
    { ...body, edges: [{ ...body.edges[0]!, to: "missing" }] },
    { ...body, edges: [body.edges[0]!, body.edges[0]!] },
    { ...body, contracts: Array.from({ length: 128 }, (_, i) => ({ ...body.contracts[0]!, id: "contract-" + i })) },
  ]) expect(serviceContextSchema.safeParse(bundle(invalid)).success).toBe(false)
})
