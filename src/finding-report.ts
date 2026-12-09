import type { Finding } from "./finding"

export function findingSummary(findings: readonly Finding[], text: (value: string) => string): string[] {
  const openCount = findings.filter(({ tracking }) => tracking.state === "open").length
  const lines = [`Active findings: ${openCount}. Closed findings: ${findings.length - openCount}.`]
  for (const finding of findings) {
    const code = finding.code
    const assessed = code.kind === "unknown" ? code.lastConclusive?.snapshot.headSha ?? "none" : code.evidence.snapshot.headSha
    lines.push(`- ${finding.id}: tracking ${finding.tracking.state}; code ${code.kind}; evidence head ${assessed}; path ${text(finding.path)}.`)
    if (code.kind === "unknown") lines.push(`  Unfinished recheck: ${code.notRun ? "not-run" : "model uncertainty"}; attempted head ${code.attemptedSnapshot.headSha}; ${text(code.reason)}.`)
    if (finding.tracking.state === "open" && finding.tracking.deferredBy) {
      lines.push(`  Deferred by comment ${finding.tracking.deferredBy.commentId}. This finding remains due.`)
      if (finding.tracking.deferredSource) lines.push(`  Feedback: ${text(finding.tracking.deferredSource.reason)}.`)
    }
    if (finding.tracking.state === "open") {
      lines.push("  ```text")
      lines.push(`  /ai-review ${finding.id} false-positive <reason>`)
      lines.push("  ```")
    }
    if (finding.tracking.state === "closed") {
      const { source, reason } = finding.tracking
      lines.push(`  Closed as ${reason}; source ${source.kind === "code-fixed" ? `code evidence at ${source.evidence.snapshot.headSha}` : `comment ${source.commentId} by ${text(source.actorLogin)}`}.`)
      if (source.kind === "duplicate") lines.push(`  Duplicate of ${source.targetId}.`)
      lines.push(`  Reopen: \`/ai-review ${finding.id} reopen <reason>\``)
    }
  }
  if (openCount > 0) {
    lines.push("")
    lines.push("Disposition commands for open findings: `false-positive`, `expected`, `accept-risk`, `defer`, or `duplicate-of <TARGET_ID>`. Use one command on one line with 1–240 code points for its reason. Closed findings can be reopened with the command beside the finding.")
  }
  return lines
}
