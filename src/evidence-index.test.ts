import { expect, test } from "bun:test"
import { changedIdentifiers, createEvidenceIndex } from "./evidence-index"

test("indexes cross-language definitions, calls, and explicit imports with exact coordinates", () => {
  const index = createEvidenceIndex(new Set(["settleInvoice"]))
  index.addSource("head", "src/Invoice.java", "class Invoice {\n  public int settleInvoice() { return 1; }\n}")
  index.addSource("head", "app/billing.py", "from billing_api import settleInvoice\n  settleInvoice()\n")
  index.addSource("merge-base", "billing.ts", "export function settleInvoice() {}")
  index.addSource("head", "web.js", "run(() => settleInvoice())")
  expect(index.find(["settleInvoice"])).toEqual([
    { identifier: "settleInvoice", side: "head", path: "app/billing.py", line: 1, column: 25, kind: "import" },
    { identifier: "settleInvoice", side: "head", path: "app/billing.py", line: 2, column: 3, kind: "call" },
    { identifier: "settleInvoice", side: "head", path: "src/Invoice.java", line: 2, column: 14, kind: "definition" },
    { identifier: "settleInvoice", side: "head", path: "web.js", line: 1, column: 11, kind: "call" },
    { identifier: "settleInvoice", side: "merge-base", path: "billing.ts", line: 1, column: 17, kind: "definition" },
  ])
  expect(changedIdentifiers("a.ts", "import { helper } from './billing'\nfunction settleInvoice() {\n return calculate()\n}", [{ startLine: 3, endLine: 3 }]))
    .toEqual(new Set(["settleInvoice", "calculate", "helper", "billing"]))
})

test("keeps eight matches per identifier and evicts tests, examples, and mocks for production", () => {
  const index = createEvidenceIndex(new Set(["calculate"]))
  for (let indexNumber = 0; indexNumber < 15; indexNumber++) index.addSource("head", "tests/" + indexNumber + ".js", "calculate()")
  index.addSource("head", "examples/demo.js", "calculate()")
  index.addSource("head", "__mocks__/billing.ts", "calculate()")
  index.addSource("merge-base", "src/main/ledger.ts", "calculate()")
  index.addSource("head", "src/main/ledger.ts", "calculate()")
  expect(index.find(["calculate"])).toHaveLength(8)
  expect(index.find(["calculate"])[0]).toMatchObject({ path: "src/main/ledger.ts", side: "head" })
})
