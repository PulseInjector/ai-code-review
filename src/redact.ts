export function redactFloor(value: string, secrets: readonly string[] = []): string {
  const strip = (text: string) => text.replace(/[\x00-\x1f\x7f]/gu, "")
  let text = strip(value)
  for (const secret of [...new Set(secrets.map(strip).filter(Boolean))].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(secret, "[redacted]")
  }
  return text
    .replace(/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@]+@/giu, "$1[redacted]@")
    .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/giu, "$1 [redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{16})\b/gu, "[redacted]")
    .replace(/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)/gu, "[redacted-private-key]")
}
