export type EvidenceSide = "head" | "merge-base"
export type EvidenceKind = "definition" | "call" | "import"
export type EvidenceLocation = { side: EvidenceSide; path: string; line: number; column: number; kind: EvidenceKind }
export type EvidenceMatch = EvidenceLocation & { identifier: string }

const excludedNames = new Set(["if", "else", "for", "while", "switch", "catch", "return", "new", "throw", "super", "async", "await", "import", "export", "from", "function", "const", "let", "var", "class", "true", "false", "null", "undefined", "None", "self", "this", "public", "private", "constructor", "package", "void"])
const usable = (name: string) => name.length >= 2 && name.length <= 128 && !excludedNames.has(name)
const productionRank = (path: string) => Number(/(?:^|[/._-])(?:tests?|examples?|mocks?|__tests__|__mocks__|spec)(?:$|[/._-])/iu.test(path))
const byText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0
const rank = (left: EvidenceLocation, right: EvidenceLocation) => productionRank(left.path) - productionRank(right.path) ||
  Number(left.side === "merge-base") - Number(right.side === "merge-base") || byText(left.path, right.path) || left.line - right.line || left.column - right.column

export const supportsLexicalEvidence = (path: string) => /\.(?:java|py|pyi|[cm]?[jt]sx?)$/iu.test(path)

function definition(line: string, java: boolean): RegExpExecArray | null {
  const declared = /\b(?:class|interface|enum|record|type|function|def|const|let|var)\s+([A-Za-z_$][\w$]*)/u.exec(line)
  if (declared) return declared
  return java ? /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|default|native)\s+)*(?:[\w$.<>?,\[\]]+)\s+([A-Za-z_$][\w$]*)\s*\(/u.exec(line)
    : /^\s*(?:(?:public|protected|private|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?::[^={]+)?\s*\{/u.exec(line)
}

function importNames(line: string): { identifier: string; offset: number }[] {
  if (!/^\s*(?:import\b|from\s+[.\w]+\s+import\b)/u.test(line)) return []
  return [...line.matchAll(/[A-Za-z_$][\w$]*/gu)].flatMap((match) =>
    usable(match[0]) && !["as", "static", "java", "javax", "com", "org", "src"].includes(match[0])
      ? [{ identifier: match[0], offset: match.index! }] : [])
}

function* sourceLines(text: string, check?: () => void): Generator<{ line: string; lineNumber: number }> {
  for (let start = 0, lineNumber = 1; start < text.length; lineNumber++) {
    if (lineNumber % 128 === 1) check?.()
    const next = text.indexOf("\n", start)
    const end = next < 0 ? text.length : next
    if (end - start <= 8_192) {
      const line = text.slice(start, end)
      if (!/^\s*(?:\/\/|\/\*|\*|#)/u.test(line)) yield { line, lineNumber }
    }
    start = end + 1
  }
}

export function changedIdentifiers(path: string, text: string, ranges: readonly { startLine: number; endLine: number }[], check?: () => void): Set<string> {
  const names = new Set<string>()
  if (!supportsLexicalEvidence(path) || !ranges.length) return names
  let lastDefinition: string | undefined
  const imports = new Set<string>()
  let range = 0
  for (const { line, lineNumber } of sourceLines(text, check)) {
    const declared = definition(line, path.endsWith(".java"))?.[1]
    if (declared && usable(declared)) lastDefinition = declared
    for (const { identifier } of importNames(line)) if (imports.size < 24) imports.add(identifier)
    while (ranges[range] && lineNumber > ranges[range]!.endLine) range++
    if (!ranges[range] || lineNumber < ranges[range]!.startLine) continue
    if (lastDefinition) names.add(lastDefinition)
    for (const match of line.matchAll(/[A-Za-z_$][\w$]*/gu)) if (usable(match[0])) names.add(match[0])
    if (names.size >= 64) break
  }
  return new Set([...names, ...imports].slice(0, 64))
}

export function createEvidenceIndex(identifiers: ReadonlySet<string>) {
  const matches = new Map<string, EvidenceMatch[]>()
  function add(match: EvidenceMatch) {
    if (!identifiers.has(match.identifier)) return
    const found = matches.get(match.identifier) ?? []
    const duplicate = found.findIndex((item) => item.kind === match.kind && item.path === match.path && item.line === match.line && item.column === match.column)
    if (duplicate >= 0) {
      if (rank(found[duplicate]!, match) <= 0) return
      found.splice(duplicate, 1)
    }
    found.push(match)
    found.sort(rank)
    if (found.length > 8) found.pop()
    matches.set(match.identifier, found)
  }
  return {
    addSource(side: EvidenceSide, path: string, text: string, check?: () => void): void {
      if (!supportsLexicalEvidence(path) || !identifiers.size) return
      for (const { line, lineNumber } of sourceLines(text, check)) {
        const push = (kind: EvidenceKind, identifier: string, offset: number) => add({ kind, identifier, side, path, line: lineNumber, column: offset + 1 })
        const declared = definition(line, path.endsWith(".java"))
        const position = declared ? declared.index + declared[0].lastIndexOf(declared[1]!) : -1
        if (declared) push("definition", declared[1]!, position)
        for (const { identifier, offset } of importNames(line)) push("import", identifier, offset)
        for (const call of line.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*(?=\()/gu)) {
          if (call.index !== position) push("call", call[1]!, call.index!)
        }
      }
    },
    find(names: Iterable<string>): EvidenceMatch[] {
      return [...new Set(names)].flatMap((name) => matches.get(name) ?? []).sort(rank)
    },
  }
}
