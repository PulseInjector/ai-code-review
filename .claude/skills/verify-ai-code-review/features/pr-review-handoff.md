# PR review handoff

The PR review command reviews a GitHub pull request by repository and number. It captures a fixed base and head from the GitHub API, freezes configuration from the base commit or the product default, runs the local reviewer against a disposable fixed repository, and writes a two-file handoff package plus a bounded replay export into a new output directory. The publisher reads review output only from the handoff package.

## Sub-features

- `pr-review-grammar` parses the `review` subcommand with canonical PR text and a relative config path.
- `pr-review-skip` skips without model work for draft, closed, fork, and unchanged PRs with no due findings while still writing a handoff.
- `handoff-package` commits exactly `review-result.json` and `run-manifest.json` through a staging rename with byte caps. Both schemas are version 4. The manifest binds fingerprint inputs to the frozen base rules, effective limits, model endpoint, product source, SDK, and prompt templates.
- `pr-review-replay` exports the allowlisted replay copy with a 64 MiB cap and exact omission records. The export includes the state proposal and request records.

## How to get to it (user POV)

- Run `bun run review -- review --repository <owner/name> --pr <number> --out <new-directory>`, and add `--config <relative-path>` when the config is not `review.config.json`.
- The command prints one JSON summary line: `runDirectory`, `outcome`, `handoffDirectory`, `artifactName`, `replayExportDirectory`, `replayIncomplete`, and `omittedTraceBytes`.
- A live PR review supports local execution with `GITHUB_TOKEN` and the three required model settings (`REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY`). Actions execution adds workflow identity and artifact names. Help and argument-rejection paths require no credentials.

## Driving it

Preconditions:

- `bun run verify doctor` passes.
- `bun run verify --area github` runs the GitHub-area test files plus the composite-equivalent Action runner. Those files cover the Action, CLI, PR review, handoff, publisher, comment, state, and workflow paths.

- **Grammar and rejection.** `bun run review -- review --help` exits `0` with the full syntax. `bun test src/cli.test.ts` drives `parseCommand` with `017` and five other noncanonical PR values and requires the review and publish boundaries to throw.
- **Skip and capture.** `src/pr-review.test.ts` calls `runPrReview` with an injected GitHub reader. Draft, closed, and fork captures skip with no model session, no Git command, and a handoff. A capture 404 produces a failed outcome with no snapshot and no handoff.
- **Dispatch paths.** Seven dispatcher tests cover complete, partial, skipped, capture failure, preparation failure, runtime failure, and interrupted partial runs through real parsing, one stdout line, and exit mapping. A fake worker with one candidate and one keep proves a reviewed result.
- **Proof.** For a captured run the handoff directory holds exactly two regular files. Check the replay export's allowlist and `artifact-omissions.json` for missing, excluded, or size-limited entries. An unavailable export, or an interrupted export without its omissions record, also sets `replayIncomplete`. Zero `omittedTraceBytes` alone does not prove completeness.
- **Scope proof.** The publisher recomputes the fingerprint, verifies the frozen configuration and base-rules digest, and validates incremental ancestry and citations.

## Gotchas

- Exit `0` covers complete, partial, and skipped. A reviewed result exits `1` only for a red stage error: `breaker-open`, `retry-exhausted`, `acceptance-unknown`, `discovery-timeout`, `verification-timeout`, `run-interrupted`, or `cleanup-failed`. `read-budget` and `request-budget` alone stay advisory with exit `0`.
- `--pr` must be canonical decimal text; `017`, `+17`, `17.0`, and surrounding whitespace reject.
- `--out` is required. It must be a new directory outside both the caller checkout and the product checkout, and the command validates it through the parent's real path before capture.
- `runDirectory` is `<out>/replay` when the review ran. It is `<out>` for a skip or a failure before the local review ran.
- A run that fails or skips after capture still writes a handoff. `handoffDirectory` is `null` when identity was never captured or the package could not be committed. A skipped run whose handoff cannot be committed converts to an `artifact-write` failure with exit `1`.
- `artifactName` is `null` for local execution and `ai-code-review-handoff-<runId>-<attempt>` under Actions.
- `previous-comment.json` is a bounded diagnostic backup. It never authorizes publication and never enters a prompt. The version 4 handoff binds an immutable state proposal to the exact captured comment receipt and complete human-comment digest. Invalid or unavailable prior state stops before model analysis.

## Finding follow-up

`src/pr-review.test.ts` runs a multi-run feedback lifecycle through `runPrReview` and `publishReview`. It keeps a finding ID through relocation and deferral, closes one by accepted risk and another by code fix, reopens one after feedback, and verifies recurrence. It also proves that unavailable feedback permission stops before model work and that permission loss before publication preserves the remote body. These are injected API observations, not hosted GitHub evidence.
