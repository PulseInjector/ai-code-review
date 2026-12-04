import type { Finding } from "./finding"

export function findingSummary(findings: readonly Finding[], text: (value: string) => string): string[] {
  const lines = [`Active findings: ${findings.filter(({ tracking }) => tracking.state === "open").length}. Closed findings: ${findings.filter(({ tracking }) => tracking.state === "closed").length}.`]
  for (const finding of findings) {
    const code = finding.code
    const assessed = code.kind === "unknown" ? code.lastConclusive?.snapshot.headSha ?? "none" : code.evidence.snapshot.headSha
    lines.push(`- ${finding.id}: tracking ${finding.tracking.state}; code ${code.kind}; evidence head ${assessed}; path ${text(finding.path)}.`)
    if (code.kind === "unknown") lines.push(`  Unfinished recheck: ${code.notRun ? "not-run" : "model uncertainty"}; attempted head ${code.attemptedSnapshot.headSha}; ${text(code.reason)}.`)
    if (finding.tracking.state === "open" && finding.tracking.deferredBy) {
      lines.push(`  Deferred by comment ${finding.tracking.deferredBy.commentId}. This finding remains due.`)
      if (finding.tracking.deferredSource) lines.push(`  Feedback: ${text(finding.tracking.deferredSource.reason)}.`)
    }
    if (finding.tracking.state === "closed") {
      const { source, reason } = finding.tracking
      lines.push(`  Closed as ${reason}; source ${source.kind === "code-fixed" ? `code evidence at ${source.evidence.snapshot.headSha}` : `comment ${source.commentId} by ${text(source.actorLogin)}`}.`)
      if (source.kind === "duplicate") lines.push(`  Duplicate of ${source.targetId}.`)
      lines.push(`  Reopen: \`/ai-review ${finding.id} reopen <reason>\``)
    }
  }
  return lines
}
