---
name: verify-ai-code-review
description: "Verify the ai-code-review CLI and review pipeline. Use after code, snapshot, runtime, or Java-fixture changes."
---

# Verify AI Code Review

## Launch

This is a short-lived CLI. There is no server to keep alive. From the repository root, install the locked dependencies with `bun install --frozen-lockfile` if needed. Run `bun run verify doctor` first. The full local check starts with:

```sh
bun run verify
```

It runs type checking, the full test suite (`bun run test` is `bun test ./src ./scripts`), SDK lifecycle, and Java toolchain. It also runs the dispatcher journeys for the `cli`, `snapshot`, and `history` areas. The fixtures are isolated temporary Git repositories. A local run blanks the model settings and uses no real credentials or live model endpoint. The GitHub composite described below runs only with `--area github`.

For a focused run, pass `--area` with one of `cli`, `snapshot`, `runtime`, `github`, `java`, `history`, `eval`, or `orchestration`. Pass `--area` more than once to combine areas. Their test files run as one command, and shared files run once. A repeated area name is rejected with the usage message. `--area github` adds the Action composite runner, `src/verification/action-cli.ts`. That runner checks the pinned `oven-sh/setup-bun` commit in `action.yml` and the Bun version, performs an offline `--frozen-lockfile` install, and runs the Action command-step tests under `--no-env-file`. The default full run leaves out the composite, so run `--area github` after an Action contract or workflow change.

A full live acceptance is explicit:

```sh
bun run verify --live
```

It requires the three `REVIEW_MODEL_*` settings described in `ENVIRONMENT.md`: `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY`. `REVIEW_MODEL_PROVIDER_ID` is optional. The run sends a model smoke request and, only if that passes, runs the three-case review acceptance. Both steps make live API calls and can incur provider charges. `bun run verify doctor --live` checks only that the values parse; it does not contact the provider or validate the key.

## Doctor

If a check fails unexpectedly, run `bun run verify doctor` before driving it again. Doctor is read-only. It checks Bun against `engines.bun`, every dependency and devDependency version against `package.json`, the `git`, `java`, and `javac` binaries, and `git rev-parse HEAD`. It prints no secret values. The check proves only the current checkout, so rerun it at the start of each verification session. Never reuse another verification run's process, temporary directory, or model session.

## Drive

Read [features/README.md](features/README.md) before selecting a journey. The areas cover the CLI in different ways:

- `--area cli` and `--area snapshot` drive the public CLI through the dispatcher, using the local review form. The `cli` area covers the local `--help` output, an invalid base revision, an unchanged range with an uncommitted edit, and a minimal `--base` invocation. The `snapshot` area covers a range whose only change is an excluded sample config. In both journeys, the model endpoint is a local request counter that rejects every request. A zero count shows that no model request reached the endpoint, not that no session was created. The journey also checks that `sessions.json` is empty and that `cleanup.json` records `notStarted: true`.
- `--area history` drives `review` and then `history` through the dispatcher. It reviews an unchanged repository, deletes the output directory, and reads the record back from durable history. It compares the stored result with the review summary's full result, checks the stored digest against the result hash, and checks only the budget policy version in the configuration record. The store must report no issues, and a prune preview must plan one deletion without applying it.
- `--area runtime` runs the runtime test files and the SDK smoke check.
- `--area java` runs the Java fixture test files and the Java toolchain smoke check.
- `--area github` runs the GitHub test files and the Action composite runner.
- `--area eval` and `--area orchestration` run their test files directly. They start no dispatcher journey.

The dispatcher provides the local review form and the `review`, `publish`, `history`, and `eval` subcommands. The local form and `review` accept `--plan`. The `history` subcommand provides query, `history telemetry`, and `history prune`. Run `bun run review -- --help` for the local usage line. Run `bun run review -- review --help` for a subcommand. The `publish`, `history`, and `eval` subcommands accept `--help` the same way.

After changing request admission, retry classification, retry caps, delay selection, or phase deadlines, run the separate `verify-request-policy` skill's model check as well. For a live workflow check, dispatch the caller workflow with the pull request number and rerun it manually after a base change. `ENVIRONMENT.md` documents the Action contract, failure recovery, and comment state limits.

## Evidence

Each `verify` run prints a new evidence directory under the system temporary directory. Keep it after the run. `summary.json` records the mode, each check's status, and whether the run removed scratch. For each command, `summary.json` records the exit code, the duration, and the names of the standard output and standard error files. The harness writes command logs and generated artifacts to the evidence directory, outside `scratch/`. The history journey also writes `history-store` and `history-survival.json` there. The Action composite creates its own `ai-code-review-action-*` directory inside the parent evidence directory, so its logs survive scratch cleanup.

The evidence directory also retains the public command output, Git fixture command logs, run `result.json`, `report.md`, `manifest.json`, the generated snapshot, and a model request counter. Scratch holds the fixture repositories and the redirected `TMPDIR` and history directory. The run removes scratch at the end. A proof is valid only when the command action and its resulting status are both present and the snapshot comes from the requested Git SHAs rather than working-tree edits. For deterministic journeys, the model counter must be zero, and the run must record no sessions. A zero exit code from `review` is not by itself proof of a complete review. Check `result.status` and coverage. Never claim live model behavior from a local stub.

## Cleanup

The CLI removes its own scratch directory and records `removedScratch` in `summary.json`. Local loopback servers stop at the end of each journey. Evidence and review artifacts remain in the printed evidence directory. The CLI never attaches to or kills processes by name. The live smoke and runtime remove their own temporary workspaces on exit, and acceptance removes its fixture repository. Do not remove evidence while investigating a failure.

## Helpers

No separate helper is required. The executable interface is `bun run verify`. `bun run verify --help` prints the supported modes and area names.
