import { createHash } from "node:crypto"
import { digestSchema } from "./identity"
import type { ActionsExecution, PullRequestIdentity } from "./pr-contracts"

export function runUrl(identity: PullRequestIdentity, execution: ActionsExecution): string {
  return `https://github.com/${identity.repository}/actions/runs/${execution.workflowRunId}/attempts/${execution.attempt}`
}

export function compareInstants(left: string, right: string): number {
  const seconds = (value: string) => Date.parse(value.replace(/\.\d+(?=Z|[+-])/u, ""))
  const time = seconds(left) - seconds(right)
  if (time !== 0) return Math.sign(time)
  const leftFraction = /\.(\d+)/u.exec(left)?.[1] ?? ""
  const rightFraction = /\.(\d+)/u.exec(right)?.[1] ?? ""
  const length = Math.max(leftFraction.length, rightFraction.length)
  const a = leftFraction.padEnd(length, "0")
  const b = rightFraction.padEnd(length, "0")
  return a < b ? -1 : a > b ? 1 : 0
}

export function compareExecutions(left: ActionsExecution, right: ActionsExecution): number {
  if (left.workflowRunId === right.workflowRunId) return Math.sign(left.attempt - right.attempt)
  const time = compareInstants(left.triggeredAt, right.triggeredAt)
  if (time !== 0) return Math.sign(time)
  return BigInt(left.workflowRunId) < BigInt(right.workflowRunId) ? -1 : 1
}

export function canonicalJson(value: unknown): string {
  const encode = (item: unknown): string | undefined => {
    if (Array.isArray(item)) return `[${item.map((child) => encode(child) ?? "null").join(",")}]`
    if (item !== null && typeof item === "object") {
      const fields: string[] = []
      for (const [key, child] of Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        const encoded = encode(child)
        if (encoded !== undefined) fields.push(`${JSON.stringify(key)}:${encoded}`)
      }
      return `{${fields.join(",")}}`
    }
    return JSON.stringify(item)
  }
  const encoded = encode(value)
  if (encoded === undefined) throw new Error("comment state is not JSON")
  return encoded
}


export const hashText = (value: string | Uint8Array) => digestSchema.parse(createHash("sha256").update(value).digest("hex"))
export const hashJson = (value: unknown) => hashText(canonicalJson(value))
