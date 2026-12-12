# Review CLI

The review CLI has three command forms. The legacy local form reviews two Git revisions and writes a Markdown report for the fixed revision range. The `review` subcommand reviews a pull request and writes a handoff package. The `publish` subcommand consumes a handoff package inside Actions.

## Sub-features

- `review-help` prints the legacy usage for `--help` alone and the full three-form syntax for `review --help` or `publish --help`.
- `review-invalid` rejects an invalid revision before publishing artifacts.
- `review-unchanged` skips model work for identical revisions and checks that `--base` alone defaults repository, head, and a private automatic output path.
- `review-grammar` rejects mixed forms, unknown or duplicate flags, noncanonical PR text, and missing values before any credential is read.

## How to get to it (user POV)

- Run `bun run review -- --base <revision>` for a local review from the current directory, or pass `--repo`, `--head`, and `--out` when needed.
- Run `bun run review -- review --help` or `bun run review -- publish --help` for the full syntax of all three forms.
- Note that `bun run review -- --help` prints only the legacy local usage line, not the full syntax.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` passes.
- Run from the repository root; the harness creates a disposable Git repository and a new evidence directory.

- **Help.** Run `bun run verify --area cli`. The public review command exits `0` and prints the documented `--repo`, `--base`, `--head`, and `--out` usage. Prove the full grammar separately: `bun run review -- review --help` and `bun run review -- publish --help` each exit `0` and print the three-form usage.
- **Invalid revision.** The same journey passes a nonexistent base revision. The CLI exits `1`, writes an error to stderr, and does not create the requested output directory.
- **Unchanged range.** The journey uses equal base and head SHAs while the fixture working tree contains an uncommitted edit. The CLI exits `0`, reports `skipped`, creates no runtime sessions, preserves the working edit, and reports the exact fixed SHAs.
- **Minimal local invocation.** From the disposable fixture repository, the same journey runs with only `--base`. It verifies the default `repo` and `HEAD`, a fresh output path under private `history/runs`, one JSON line on stdout, a human summary on stderr, and zero model requests.
- **Grammar rejection.** `bun run review -- review --repository owner/repo --pr 017 --out <new-directory>` exits `1` with `--pr must be a positive decimal number` on stderr and creates no output directory. The same rule rejects `+17`, `17.0`, surrounding whitespace, and leading zeros at every PR-input boundary, in both the review and publish forms.
- **Proof.** Inspect the printed evidence directory's `summary.json`, command stdout/stderr files, `unchanged/result.json`, `unchanged/report.md`, and `unchanged/material/head/notes.txt`. `cli-model-requests.json` must report zero.

## Gotchas

- Exit code `0` for the legacy form includes `skipped` and `partial`; inspect `result.status` and coverage. The PR and publish forms have their own exit mappings; see the PR review handoff and publish comment feature files.
- All printed help forms use `bun run src/cli.ts ...`. The documented `bun run review -- ...` commands invoke the same entry point.
- `--out` must be a new directory outside the target repository.
- The uncommitted edit must not appear in the snapshot, and Git refs and status must remain unchanged by review.
- The CLI and snapshot verification areas drive the legacy local form. `bun run verify --area github` covers PR review and publish dispatch through injected adapters. A full live workflow run requires an Actions context.

## Segment 6 planning

`bun test src/cli.test.ts` drives local `--plan` against fixed disposable commits
with no model key and compares repeated output bytes. It proves no history or
output directory appears, rejects `--out`, and checks invalid route redaction.
The PR plan dispatch uses the real analyzer with an injected repository reader;
it proves fixed-repository disposal after both success and analysis failure.
These deterministic PR tests are not hosted GitHub evidence.
