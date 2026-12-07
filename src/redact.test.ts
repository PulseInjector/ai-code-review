import { expect, test } from "bun:test"
import { redactFloor } from "./redact"

test("control bytes cannot splice active secrets or credential patterns", () => {
  for (const secret of ["active-secret-123", "ghp_abcdefghijklmnopqrstuvwxyz", "github_pat_abcdefghijklmnop", "sk-abcdefghijklmnop", "AKIAABCDEFGHIJKLMNOP"]) {
    const spliced = `${secret.slice(0, 7)}\x07${secret.slice(7)}`
    expect(redactFloor(spliced, ["active-secret-123"])).toBe("[redacted]")
  }
})

test("URL credentials, authorization headers and private keys are removed", () => {
  const text = "https://alice:private@example.invalid/v1 Bearer abcdef123 Basic abcdef456 -----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----"
  const cleaned = redactFloor(text)
  for (const secret of ["alice:", "abcdef123", "abcdef456", "PRIVATE KEY"]) expect(cleaned).not.toContain(secret)
  expect(cleaned).toContain("https://[redacted]@example.invalid/v1")
})

test("redaction is deterministic and handles overlapping secrets longest first", () => {
  expect(redactFloor("abcdef abc", ["abc", "abcdef"])).toBe("[redacted] [redacted]")
  expect(redactFloor("plain text")).toBe("plain text")
})
