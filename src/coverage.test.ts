import { expect, test } from "bun:test"
import { classifyPath, deriveSkip } from "./coverage"
const paths = ["vendor/chart/Chart.yaml", "vendor/chart/templates/service.tpl", "vendor/deploy/kustomization.yaml", "vendor/deploy/service.txt", "workspace/bun.lock", "workspace/workspace.toml"]
const policy = { baseSha: "a".repeat(40), paths, migrationRoots: ["vendor/schema-updates"] }
test("force rules override every noise and base attribute exclusion", () => {
  for (const path of ["vendor/a.sql", "generated/db/migrate/1.rb", "vendor/schema-updates/001.ts", ".github/workflows/build.yml", "generated/a.tf", "vendor/x.tfvars.json", "vendor/CODEOWNERS", "dist/package.json", "build/Cargo.toml", "vendor/pom.xml", "build/build.gradle.kts", "vendor/go.mod", "vendor/pyproject.toml", "vendor/Gemfile", "vendor/composer.json", "vendor/requirements-dev.txt", "vendor/Pipfile", "vendor/setup.py", "vendor/setup.cfg", "vendor/.gitattributes", ...paths.filter((path) => !path.endsWith("bun.lock"))]) {
    const result = classifyPath(path, { ...policy, attributes: new Map([[path, ["linguist-generated", "linguist-vendored"]]]) })
    expect(result.kind).toBe("admitted")
    expect(result.forceRules.length).toBeGreaterThan(0)
  }
  expect(classifyPath("vendor/service.yaml", policy, "apiVersion: v1\nkind: Service\n").forceRules).toContain("force.kubernetes")
})
test("noise exclusions keep provenance and cannot override security or confinement", () => {
  expect(classifyPath("vendor/a.ts", policy)).toMatchObject({ kind: "excluded", exclusion: { ruleId: "noise.vendored", source: "registry" } })
  expect(classifyPath("src/a.ts", { ...policy, attributes: new Map([["src/a.ts", ["linguist-generated"]]]) })).toMatchObject({ kind: "excluded", exclusion: { source: "base-attributes", sourceSha: policy.baseSha } })
  expect(classifyPath("testdata/a.ts", policy).kind).toBe("admitted")
  expect(classifyPath(".github/config.txt", policy).kind).toBe("admitted")
  expect(classifyPath("../x.sql", policy)).toMatchObject({ kind: "incomplete", incomplete: { reason: "unsafe-path" } })
  expect(classifyPath("secrets.sql", policy)).toMatchObject({ kind: "incomplete", incomplete: { reason: "security-policy" } })
})
test("skip requires zero admitted work, incomplete paths, and due rechecks", () => {
  expect(deriveSkip({ changedCount: 0, admittedCount: 0, incompleteCount: 0 })).toEqual({ reason: "no-changes" })
  expect(deriveSkip({ changedCount: 2, admittedCount: 0, incompleteCount: 0 })).toEqual({ reason: "all-paths-excluded" })
  expect(deriveSkip({ changedCount: 2, admittedCount: 0, incompleteCount: 1 })).toBeNull()
  expect(deriveSkip({ changedCount: 0, admittedCount: 0, incompleteCount: 0, dueRechecks: 1 })).toBeNull()
})

test("structured noise and ordinary sensitive inputs keep their exclusion rules", () => {
  for (const path of ["credentials.json", "secrets.yaml", ".claude/settings.json", ".opencode/opencode.json"]) {
    expect(classifyPath(path, policy, "apiVersion: v1\nkind: Secret\n")).toMatchObject({ kind: "excluded", exclusion: { reason: "security-policy" } })
  }
  for (const path of ["secrets.sql", "migrations/secret.ts", ".github/workflows/token.yml"]) {
    expect(classifyPath(path, policy)).toMatchObject({ kind: "incomplete", incomplete: { reason: "security-policy" } })
  }
  for (const path of ["dist/stats.json", "coverage/coverage-final.json", "vendor/data.json", "node_modules/pkg/config.json", "vendor/plain.yaml"]) {
    expect(classifyPath(path, policy)).toMatchObject({ kind: "excluded", exclusion: { source: "registry" } })
  }
  expect(classifyPath("src/generated.ts", { ...policy, attributes: new Map([["src/generated.ts", ["linguist-generated"]]]) })).toMatchObject({ kind: "excluded", exclusion: { source: "base-attributes", sourceSha: policy.baseSha } })
})

test("root infrastructure markers only force their own paths", () => {
  const rootPolicy = { ...policy, paths: ["Chart.yaml", "kustomization.yaml"] }
  for (const path of ["AGENTS.md", "REVIEW.md", ".env", "vendor/a.ts", "node_modules/pkg/config.json"]) {
    const decision = classifyPath(path, rootPolicy)
    expect(decision.kind).toBe("excluded")
    expect(decision.forceRules).toEqual([])
  }
  for (const path of ["Chart.yaml", "Chart.lock", "values-prod.yml", "templates/service.tpl", "charts/a/file.tpl", "crds/resource.yaml"]) expect(classifyPath(path, rootPolicy).forceRules).toContain("force.helm")
  expect(classifyPath("vendor/plain.yaml", rootPolicy).forceRules).toEqual([])
})
