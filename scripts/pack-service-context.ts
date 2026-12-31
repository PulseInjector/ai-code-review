import { readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { canonicalJson, hashJson, hashText } from "../src/canonical-json"
import { gitTreeEntry, readGitBlobs } from "../src/git-blobs"
import { decodeServiceText, parseServiceContext, serviceContextSpecSchema, serviceSourceByteLimit } from "../src/service-context"

async function main(args: string[]): Promise<void> {
  const [specFlag, specPath, outputFlag, outputPath] = args
  if (args.length !== 4 || specFlag !== "--spec" || !specPath || !outputPath || (outputFlag !== "--out" && outputFlag !== "--check")) {
    throw new Error("usage: bun run context:pack --spec <path> (--out <path> | --check <path>)")
  }
  const { sources: locations, ...spec } = serviceContextSpecSchema.parse(JSON.parse(await readFile(specPath, "utf8")))
  const deadline = Date.now() + 60_000
  const sources = []
  for (const { repo: location, ...source } of locations) {
    const repo = resolve(dirname(specPath), location)
    const entry = gitTreeEntry({ repo, commitSha: source.commitSha, path: source.path, deadline })
    if (!entry?.regular || entry.bytes > serviceSourceByteLimit) throw new Error("invalid or oversized fixed source: " + source.sourceId)
    const bytes = (await readGitBlobs({ repo, objects: [entry], maxBytes: serviceSourceByteLimit, deadline })).get(entry.oid)!
    sources.push({ ...source, text: decodeServiceText(bytes), sha256: hashText(bytes) })
  }
  const byId = <T>(id: (item: T) => string) => (a: T, b: T) => Buffer.compare(Buffer.from(id(a)), Buffer.from(id(b)))
  const bundle = { ...spec, sources: sources.sort(byId((source) => source.sourceId)),
    contracts: spec.contracts.sort(byId((contract) => contract.id)), edges: spec.edges.sort(byId((edge) => edge.id)) }
  const bytes = Buffer.from(canonicalJson({ ...bundle, bundleDigest: hashJson(bundle) }) + "\n")
  parseServiceContext(bytes)
  if (outputFlag === "--check") {
    if (!(await readFile(outputPath)).equals(bytes)) throw new Error("service context differs from the packed bytes")
  } else {
    await writeFile(outputPath, bytes)
  }
}

if (import.meta.main) await main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "service context packing failed")
  process.exitCode = 1
})
