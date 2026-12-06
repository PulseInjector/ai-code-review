# PR Review Handoff

The PR review command reviews a GitHub pull request by owner/name and number, captures a fixed base and head from the GitHub API, freezes configuration from the base commit or the product default, runs the local reviewer against a disposable fixed repository, and writes a two-file handoff package plus a bounded replay export into a new output directory. The handoff package is the only review output the publisher trusts.

## Sub-features

- `pr-review-grammar` parses the review subcommand with canonical PR text and a relative config path.
- `pr-review-skip` skips without model work for draft, closed, fork, and unchanged PRs with no due findings while still writing a handoff.
- `pr-review-handoff` commits exactly `review-result.json` and `run-manifest.json` through a staging rename with byte caps. The manifest binds fingerprint inputs to the frozen base rules, effective limits, model endpoint, product source, SDK, and prompt templates.
- `pr-review-replay` exports the allowlisted replay copy with a 64 MiB cap and exact omission records. The export includes state proposals and request records.

## How to get to it (user POV)

- Run `bun run review -- review --repository <owner/name> --pr <number> [--config <relative-path>] --out <new-directory>`.
- The command prints one JSON summary line: `runDirectory`, `outcome`, `handoffDirectory`, `artifactName`, `replayExportDirectory`, `replayIncomplete`, `omittedTraceBytes`.
- A live PR review supports local execution with `GITHUB_TOKEN` and the four `REVIEW_MODEL_*` settings from `ENVIRONMENT.md`. Actions execution adds workflow identity and artifact names. Help and argument-rejection paths require no credentials.

## Driving it

Preconditions:

- `bun run verify doctor` passes.
- `bun run verify --area github` passes the `pr-review-handoff` journey through the public dispatcher, fake GitHub adapter, real disposable Git repository, and the composite-equivalent runner.

- **Grammar and rejection.** `bun run review -- review --help` exits `0` with the full syntax. `--pr 017` exits `1` with `--pr must be a positive decimal number` and no output directory.
- **Dispatch journeys.** The unit tests drive the production dispatcher with injected adapters: a draft PR proves a skip with no model or worker calls, a fake worker with one candidate and one keep proves a reviewed result, a capture 404 proves a failed outcome with no handoff, and seven journeys cover complete, partial, skipped, capture failure, preparation failure, runtime failure, and interrupted partial through real parsing, one stdout line, and exit mapping.
- **Proof.** For a captured run the handoff directory holds exactly two regular files. Check the replay export's allowlist and `artifact-omissions.json` for missing, excluded, or size-limited entries. An unavailable export or an interrupted export without its omissions record also sets `replayIncomplete`; zero `omittedTraceBytes` alone does not prove completeness.
- **Scope proof.** The publisher recomputes the fingerprint, verifies the frozen configuration and base-rules digest, and validates incremental ancestry and citations.

## Gotchas

- Exit `0` covers complete, partial, and skipped; a reviewed result exits `1` only for a red stage error such as `retry-exhausted`, `discovery-timeout`, `verification-timeout`, `run-interrupted`, or `cleanup-failed`. `read-budget` and `request-budget` alone stay advisory with exit `0`.
- `--pr` must be canonical decimal text; `017`, `+17`, `17.0`, and whitespace reject.
- `--out` must be a new directory outside both the caller checkout and the product checkout, validated through the parent's real path before capture.
- `runDirectory` is `<out>/replay` on the successful path but `<out>` on a pre-replay failure.
- A captured-but-skipped or captured-but-failed run still writes a handoff. `handoffDirectory` is `null` when identity was never captured or the package could not be committed; a skipped run whose handoff cannot be committed converts to an `artifact-write` failure with exit `1`.
- `artifactName` is `null` for local execution and `ai-code-review-handoff-<runId>-<attempt>` only under Actions.
- `previous-comment.json` is a bounded diagnostic backup, never authority for publication and never inserted into prompts. The schema version 2 handoff binds an immutable state proposal to the exact captured comment receipt and complete human-comment digest. Invalid or unavailable prior state stops before model analysis.

## Finding follow-up

The GitHub area runs the local seven-step feedback lifecycle through `runPrReview`
and `publishReview`. It checks stable IDs through relocation, human closure, code
fixes, reopening, and verified recurrence. The same journey verifies that an
unavailable permission stops before model work and that permission loss before
publication preserves the remote body. These are injected API observations, not
hosted GitHub acceptance evidence.
