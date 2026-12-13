# AI Code Review Verification Map

Read this index before running a user-facing verification journey. The app is a short-lived CLI. `bun run verify doctor` is the read-only baseline check, and `bun run verify` runs the default local suite.

## Baseline

- Work from the repository root with Bun `1.4.4` and locked dependencies installed.
- Run `bun run verify doctor` at the start of each verification session. It checks Bun, every dependency and devDependency version, the `git`, `java`, and `javac` binaries, and resolves `HEAD`. Never reuse another run's process, temporary directory, or model session.
- The default `bun run verify` runs type checking, the full test suite (`bun test ./src ./scripts`), SDK lifecycle, Java toolchain, and the `cli`, `snapshot`, and `history` dispatcher journeys. It does not run the GitHub composite.
- `--area` accepts `cli`, `snapshot`, `runtime`, `github`, `java`, `history`, `eval`, and `orchestration`. Pass it more than once to combine areas. Their test files run once under `area-tests`, and a repeated area name exits `1` with the usage message. `--area github` runs the Action composite: pinned setup-bun commit and Bun version checks, an offline frozen install, and the Action command-step tests under `--no-env-file`.
- The verification CLI creates isolated Git repositories and evidence under a fresh system temporary directory. Command logs and artifacts go to the evidence directory. Fixture repositories and the redirected `TMPDIR` and history directory go to `scratch/`, which the run removes.
- Never point a verification command at the user's active repository as a fixture or delete a directory that the run did not create.
- Local runs blank the model settings, remove `GIT_*` variables, and point `TMPDIR` and `REVIEW_HISTORY_DIRECTORY` at the scratch directory. They contact no live GitHub or model service. `bun run verify --live` is opt-in, uses the configured endpoint, and can incur API charges.
- The PR `review` subcommand supports local execution with `GITHUB_TOKEN` and model configuration. The `publish` subcommand requires an Actions execution context. The `github` area covers both with injected adapters and the composite runner.

## Proof rules

- The `cli`, `snapshot`, and `history` areas drive the public commands through the dispatcher. The `runtime`, `java`, `github`, `eval`, and `orchestration` areas run test files directly. `runtime` and `java` also run a smoke check, and `github` also runs the Action composite. Do not call internal helpers as proof of a user journey.
- Preserve the command's standard output and standard error, exit code, report, result, manifest, and exact snapshot evidence. The evidence directory survives the run. Scratch is removed.
- Check Git refs and working-tree state before and after the review to prove the command used fixed revisions.
- For no-model journeys, require the local endpoint request counter to remain zero and runtime session artifacts to be empty.
- Treat `partial` and `skipped` as distinct from `complete`, even when the command exits with code zero.
- A driving section names only journeys that exist in `src/verification` at the time it is written. When an area journey is added, renamed, or reorganized, the matching feature file's driving section changes in the same commit.

## Features

- [Review CLI](./review-cli.md) covers the review CLI: help, invalid input, unchanged revisions, and grammar rejection.
- [Snapshot coverage](./snapshot-coverage.md) covers included and excluded inputs, multi-dimensional status derivation, and fixed-commit snapshots.
- [Runtime checks](./runtime.md) covers worker timeout, SDK lifecycle, proxy routing, structured result submission, request policy, session cleanup, and explicit live acceptance.
- [Java fixtures](./java-fixtures.md) covers the behavioral oracle for defect, fix, and guarded code.
- [Local history](./local-history.md) covers durable local review evidence, private storage, crash recovery, and pruning.
- [Discovery orchestration](./orchestration.md) covers deterministic scope tiering, shared-budget concurrent specialists, and Control B.
- [Evaluation](./evaluation.md) covers frozen schedules, adjudication, pure metrics, and durable report reconstruction.
- [PR review handoff](./pr-review-handoff.md) covers the review subcommand, the handoff package, and the replay export.
- [Handoff admission](./handoff-admission.md) covers package validation at the publish trust boundary.
- [Publish comments](./publish-comments.md) covers the publish subcommand, comment reconciliation, and the comment state.
