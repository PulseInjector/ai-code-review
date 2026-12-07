# Java Fixtures

The Segment 4 quality suite adds eight families and 24 fixed review ranges.
`bun run verify --area java` also rebuilds their fixed commits, runs external
oracles on all 32 base, defect, normal, and fix commits, checks suite separation,
and scans prepared material and prompts for label leakage. The assertions and
labels remain outside generated repositories. `--area snapshot` includes the
same material-isolation checks. These are engineering checks without model
calls, separate from acceptance model evaluation.

The Java fixture supplies a small executable behavior oracle so the review acceptance cases have known defect, fix, and guarded outcomes.

## Sub-features

- `java-toolchain` checks Java and javac availability by compiling and running a temporary class.
- `java-defect` proves the defect fixture fails its assertions.
- `java-fix` proves the corrected fixture passes.
- `java-guarded` proves the guarded variant passes.
- `java-lifecycle` compiles base and H1–H5, independently checks null-result and
  missing-filter defects, and verifies the normal path. Its controller assertions
  stay outside the generated target repository.

## How to get to it (user POV)

- Run `bun run smoke:java` for the toolchain check.
- Run `bun test src/fixtures/java-review.test.ts src/fixtures/java-lifecycle.test.ts` for the fixture behavior oracle.
- Run `bun run verify --area java` for both checks through the verification CLI.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` reports Java and javac as runnable.

- **Toolchain.** Run `bun run verify --area java`. The temporary Java program compiles and runs; the smoke captures the success marker and prints `{"smoke":"java-toolchain","status":"passed"}`.
- **Fixture outcomes.** The fixture tests require the pinned SHAs to match, the commit topology to hold, and base and fix to pass, the injected defect to fail, and the guarded branch to pass. The test process exits `0` only when all of these hold.
- **Proof.** Inspect the printed evidence directory's command logs and `summary.json`; the fixture test must have exit code `0`.

## Gotchas

- A missing JDK is an unmet prerequisite, not evidence that the review detector failed.
- The Java toolchain smoke and fixture tests use temporary files; fixture commit SHAs are fixed by deterministic fixture tests.
- Live model accuracy is covered separately by `bun run verify --live`.
