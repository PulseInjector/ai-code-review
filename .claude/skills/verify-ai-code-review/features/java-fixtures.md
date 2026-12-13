# Java fixtures

The quality suite has eight isolated Java families and 24 fixed review ranges. `bun run verify --area java` rebuilds each family's fixed commits, runs an external oracle on all five commits per family, checks suite separation, and scans prepared material and prompts for label leakage. These are engineering checks without model calls.

The base review fixture supplies a small executable behavior oracle so the review acceptance cases have known defect, fix, and guarded outcomes.

## Sub-features

- `java-toolchain` checks Java and javac availability by compiling and running a temporary class.
- `java-defect` proves the defect fixture fails its assertions.
- `java-fix` proves the corrected fixture passes.
- `java-guarded` proves the guarded variant passes.
- `java-lifecycle` compiles base and H1 to H5, independently checks the null-result and missing-filter defects, and verifies the normal path. Its controller assertions stay outside the generated target repository.
- `java-quality` rebuilds the eight families, checks their five fixed commits, and runs the external oracle on each commit. The oracle fails on `defect` and `persist` and passes on `base`, `normal`, and `fix`.

## How to get to it (user POV)

- Run `bun run smoke:java` for the toolchain check.
- Run `bun test src/fixtures/java-review.test.ts src/fixtures/java-lifecycle.test.ts src/fixtures/java-eval.test.ts` for the fixture behavior oracles.
- Run `bun run verify --area java` for the smoke and all three test files through the verification CLI.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` reports Java and javac as runnable.

- **Toolchain.** Run `bun run verify --area java`. The temporary Java program compiles and runs, and the smoke prints `{"smoke":"java-toolchain","status":"passed"}`.
- **Base review fixture.** `src/fixtures/java-review.test.ts` requires the pinned SHAs and commit topology to hold. Base and fix must pass the behavior assertions, the injected defect must fail, and the guarded branch must pass.
- **Lifecycle fixture.** `src/fixtures/java-lifecycle.test.ts` checks base and H1 to H5. The oracle observes the null-result defect from H1 onward, the missing-filter defect at H3 and H5, and the normal path at every commit.
- **Quality catalog.** `src/fixtures/java-eval.test.ts` checks eight families, four categories per split, and 24 review ranges. Families and leakage groups cannot cross suites. Each family has five fixed commits (`base`, `defect`, `normal`, `fix`, and `persist`) that match `fixtures/java-eval/<suite>/<family>/commits.json`. The oracle fails on `defect` and `persist` and passes on the other three. Every case range prepares complete material, and the prompts and material contain no truth sentinel, oracle marker, assertion class name, or adjudicator marker.
- **Overflow regression.** The frozen development truth also records the proration overflow in `dev-computed:fix`. The overflow assertion passes on `defect` and `normal` and fails on `fix` with `integer product overflow: expected 100000000 but got -38547332`.
- **Proof.** Inspect the evidence directory's command logs and `summary.json`. The lifecycle test also writes `oracle.json`. Each command must exit `0`.

## Gotchas

- A missing JDK is an unmet prerequisite, not evidence that the review detector failed.
- The Java toolchain smoke and fixture tests use temporary files. Deterministic fixture tests fix the commit SHAs.
- `bun run verify --area snapshot` also runs `src/fixtures/java-eval.test.ts`, so it includes the same material-isolation checks.
- Live model accuracy is covered separately by `bun run verify --live`.
