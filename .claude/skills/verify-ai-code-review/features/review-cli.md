# Review CLI

The CLI has one entry point and several command forms. The local form reviews two Git revisions and writes a Markdown report. The `review` subcommand reviews a pull request and writes a handoff package. The `publish` subcommand consumes a handoff package inside Actions. `history` and `eval` are utility subcommands. This page covers help, local review, and planning. The PR review handoff, publish comments, local history, and evaluation pages cover the other forms.

## Sub-features

- `review-help` prints the local usage line for `--help` alone and the full syntax for `review --help`, `publish --help`, `history --help`, or `eval --help`.
- `review-invalid` rejects an invalid revision before publishing artifacts.
- `review-unchanged` skips model work for identical revisions and checks that `--base` alone defaults the repository, the head, and a private automatic output path.
- `review-grammar` rejects mixed forms, unknown or duplicate flags, noncanonical PR text, and missing values before any credential is read.
- `review-plan` prints a deterministic plan for a local range or a pull request without model work.

## How to get to it (user POV)

- Run `bun run review -- --base <revision>` for a local review from the current directory. Add `--repo`, `--head`, or `--out` when needed.
- Run `bun run review -- --plan --base <revision>` for a local plan.
- Run `bun run src/cli.ts review --plan --repository <owner/name> --pr <number>` for a PR plan.
- Run `bun run review -- review --help`, `bun run review -- publish --help`, `bun run history -- --help`, or `bun run eval -- --help` for the full syntax of all command forms.
- Note that `bun run review -- --help` prints only the local usage line.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` passes.
- Run from the repository root. The harness creates a disposable Git repository and a new evidence directory.

- **Help.** Run `bun run verify --area cli`. The public review command exits `0` and prints the documented `--repo`, `--base`, `--head`, and `--out` usage. `bun run review -- review --help` and `bun run review -- publish --help` exit `0` and print the full syntax. `bun run eval -- --help` exits `0` and lists the preflight and pending forms. `bun run history -- --help` uses the same help-only branch.
- **Invalid revision.** The area passes a nonexistent base revision. The CLI exits `1`, writes an error to stderr, and creates no output directory.
- **Unchanged range.** The area uses equal base and head SHAs while the fixture working tree holds an uncommitted edit. The CLI exits `0`, reports `skipped`, creates no runtime sessions, preserves the working edit, and reports the fixed SHAs.
- **Minimal local invocation.** The area runs the fixture with only `--base`. It checks the default repository and head, a fresh output path under private `history/runs`, one JSON line on stdout, a human summary on stderr, and zero model requests.
- **Proof.** Inspect the evidence directory's `summary.json`, command logs, `unchanged/result.json`, `unchanged/report.md`, and `unchanged/material/head/notes.txt`. `cli-model-requests.json` must report zero.

## Plan without model work

A plan resolves fixed SHAs and applies the same path, patch, and context limits as a review. It emits one deterministic JSON object with canonical array ordering, coverage decisions, matched force and noise rules, budget counts, policy diagnostics, and validated secret-free model routes. There is no UUID or timestamp. Missing route fields appear as `unconfigured`, and the output names the missing base URL and model ID. Model API keys are never required. Invalid supplied fields fail without echoing values. The command rejects `--out` with `--plan` and creates no run directory or journal.

PR planning removes its disposable fixed repository on success and analysis failure. It skips fork, closed, and draft PRs before fetching repository material. For eligible PRs it previews fixed-snapshot classification without loading incremental checkpoints or due rechecks.

`bun test src/cli.test.ts` drives the local plan and the successful PR plan through `dispatchCommand`, and calls `planPullRequest` directly for the analysis-failure path. It compares repeated output bytes, checks that a local plan creates only the fixture repository, rejects `--out`, and checks invalid route redaction. It also proves PR repository disposal after success and analysis failure.

## Command grammar

`--pr` must be canonical positive decimal text. `bun test src/cli.test.ts` calls `parseCommand` at both the review and publish boundaries and requires `017`, `00017`, `+17`, `17.0`, ` 17`, and `17 ` to throw. A process-level test also shows that an unknown option exits `1` with empty stdout and a sanitized stderr line.

## Gotchas

- Exit code `0` for the local form includes `skipped` and `partial`. Inspect `result.status` and coverage.
- Printed help shows `bun run src/cli.ts` for the review and publish forms and `bun run history` or `bun run eval` for the utility forms. The `bun run review -- ...`, `bun run history -- ...`, and `bun run eval -- ...` wrappers invoke the same entry point.
- `--out` must be a new directory outside the target repository.
- The uncommitted edit must not appear in the snapshot, and Git refs and status must stay unchanged by the review.
- The CLI and snapshot verification areas drive the local review form. `bun run verify --area github` runs the GitHub-area test files, including the PR review and publish tests. Most of those tests call `runPrReview` or `publishReview` with injected adapters. The dispatcher tests cover argument parsing, the single stdout line, and exit mapping.
