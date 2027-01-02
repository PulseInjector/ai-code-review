import { z } from "zod"
import { hashJson, hashText } from "./canonical-json"
import { relativePathSchema, splitLines } from "./contracts"
import { digestSchema, repositoryNameSchema, serviceSourceIdSchema } from "./identity"
import { gitTreeEntry, readGitBlobs } from "./git-blobs"
import { serviceContextPath } from "./coverage"

export const serviceContextByteLimit = 262_144
export const serviceSourceByteLimit = 32_768

const serviceNameSchema = serviceSourceIdSchema
export const serviceSourceLocationSchema = z.strictObject({
  sourceId: serviceSourceIdSchema,
  service: serviceNameSchema,
  repository: repositoryNameSchema,
  commitSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  path: relativePathSchema.refine((path) => !path.split("/").includes(".git")),
})

const sourceSchema = serviceSourceLocationSchema.extend({
  sha256: digestSchema,
  text: z.string().refine((text) => Buffer.from(text).toString("utf8") === text && !text.includes("\0") && Buffer.byteLength(text) <= serviceSourceByteLimit,
    "expected bounded UTF-8 service source text without NUL bytes"),
})
const rangeShape = { id: serviceSourceIdSchema, sourceId: serviceSourceIdSchema, startLine: z.int().positive(), endLine: z.int().positive() }
const body = {
  schemaVersion: z.literal(1),
  service: serviceNameSchema,
  contracts: z.array(z.strictObject(rangeShape)).max(128),
  edges: z.array(z.strictObject({ ...rangeShape, from: serviceNameSchema, to: serviceNameSchema })).max(128),
}
export const serviceContextSpecSchema = z.strictObject({
  ...body,
  sources: z.array(serviceSourceLocationSchema.extend({ repo: z.string().min(1) })).max(32),
})

export const serviceContextSchema = z.strictObject({
  ...body, sources: z.array(sourceSchema).max(32), bundleDigest: digestSchema,
}).superRefine(({ bundleDigest, ...bundle }, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message })
  if (bundleDigest !== hashJson(bundle)) issue(["bundleDigest"], "bundle digest does not match canonical content")
  if (bundle.contracts.length + bundle.edges.length > 128) issue(["edges"], "expected at most 128 contracts and edges in total")
  const sources = new Map<string, number>()
  const services = new Set([bundle.service])
  for (const [index, source] of bundle.sources.entries()) {
    const id = source.sourceId.toLowerCase()
    if (sources.has(id)) issue(["sources", index, "sourceId"], "duplicate source filename")
    sources.set(id, splitLines(source.text).length)
    services.add(source.service)
    if (source.sha256 !== hashText(source.text)) issue(["sources", index, "sha256"], "source digest does not match exact text bytes")
  }
  for (const key of ["contracts", "edges"] as const) {
    const ids = new Set<string>()
    for (const [index, item] of bundle[key].entries()) {
      if (ids.has(item.id)) issue([key, index, "id"], "duplicate ID")
      ids.add(item.id)
      const lines = sources.get(item.sourceId)
      if (lines === undefined) issue([key, index, "sourceId"], "source ID is absent from the bundle")
      else if (item.startLine > item.endLine || item.endLine > lines) issue([key, index, "endLine"], "line range is outside the source")
    }
  }
  for (const [index, edge] of bundle.edges.entries()) {
    if (!services.has(edge.from)) issue(["edges", index, "from"], "unknown service endpoint")
    if (!services.has(edge.to) || edge.from === edge.to) issue(["edges", index, "to"], "invalid destination service")
  }
})

export type ServiceContext = z.infer<typeof serviceContextSchema>
export const serviceContextCatalogSchema = z.strictObject({
  ...body, bundleDigest: digestSchema,
  sources: z.array(sourceSchema.pick({ sourceId: true, service: true, sha256: true })).max(32),
})
export type ServiceContextCatalog = z.infer<typeof serviceContextCatalogSchema>
export const serviceContextCatalog = ({ sources, ...bundle }: ServiceContext): ServiceContextCatalog => ({
  ...bundle, sources: sources.map(({ sourceId, service, sha256 }) => ({ sourceId, service, sha256 })),
})
export const serviceSourcePath = (sourceId: string): string => "contracts/" + serviceSourceIdSchema.parse(sourceId) + ".txt"

export function decodeServiceText(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  if (text.includes("\0")) throw new Error("service context text contains a NUL byte")
  return text
}

export function parseServiceContext(bytes: Uint8Array): ServiceContext {
  if (bytes.byteLength > serviceContextByteLimit) throw new Error("service context exceeds 262144 bytes")
  return serviceContextSchema.parse(JSON.parse(decodeServiceText(bytes)))
}

export class ServiceContextError extends Error {}

export async function readBaseServiceContext(input: { repo: string; baseSha: string; deadline: number; env?: Record<string, string>; signal?: AbortSignal }): Promise<ServiceContext | null> {
  input.signal?.throwIfAborted()
  try {
    const entry = gitTreeEntry({ ...input, commitSha: input.baseSha, path: serviceContextPath })
    if (entry === null) return null
    if (!entry.regular || entry.bytes > serviceContextByteLimit) throw new Error("expected a regular bundle within its byte limit")
    const blobs = await readGitBlobs({ ...input, objects: [entry], maxBytes: serviceContextByteLimit })
    return parseServiceContext(blobs.get(entry.oid)!)
  } catch (error) {
    input.signal?.throwIfAborted()
    if (Date.now() >= input.deadline) throw error
    throw new ServiceContextError("invalid .review/service-context.json at baseSha", { cause: error })
  }
}
