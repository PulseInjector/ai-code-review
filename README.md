# AI code review

ai-code-review reviews fixed Git snapshots of a pull request or a local branch.
Discovery proposes candidate defects, and only findings that pass independent
verification and citation checks reach the report. It runs from a checkout or in
GitHub Actions on Bun. It needs no backend service or database server, and it
sends model requests to an endpoint that serves OpenAI-compatible chat
completions.

## What it does

- Freezes the base, head, and merge-base commits into a read-only snapshot with
  numbered patches. Every excluded path and every exhausted limit stays visible
  in the report.
- Separates discovery from verification. A report includes at most five
  verified findings, and a candidate without a valid citation is dropped.
- Tracks findings across pull request updates with stable IDs, a code state and
  a tracking state, and explicit dispositions. A follow-up limit caps automatic
  runs that leave findings open.
- Keeps one comment per pull request. The comment's bounded state preserves
  finding identity and decisions after the workflow artifacts expire.
- Appends local reviews to private JSONL history that survives deletion of the
  run directory.

## Add review to GitHub Actions

The hosted workflow reviews collaborator branches in the same repository. Fork
pull requests are outside the current scope. You need a model endpoint that
supports OpenAI-compatible chat completions.

1. In the repository, open **Settings > Secrets and variables > Actions** and
   add three settings:

   | Kind | Name | Value |
   | --- | --- | --- |
   | Variable | `REVIEW_MODEL_BASE_URL` | Base URL of the model endpoint |
   | Variable | `REVIEW_MODEL_ID` | Model ID exposed by the endpoint |
   | Secret | `REVIEW_MODEL_API_KEY` | API key for the endpoint |

   Store the key as a secret. Do not put it in the workflow file.

2. Copy [examples/caller.yml](examples/caller.yml) to
   `.github/workflows/review.yml`. Keep the full commit SHA on its `uses` line.
   Add [review.config.json](review.config.json) to the base branch. Optionally,
   add a `REVIEW.md` with repository-specific review rules.

3. Open a pull request from a collaborator branch. The workflow writes one
   summary comment with findings, coverage, the reviewed commits, and a link to
   the Actions run.

The reusable workflow also accepts `model-provider-id`, which defaults to
`openai-compatible`, and `verification-model-id`, which selects a second model
for verification and rechecks on the same endpoint and key.

The example starts a review on open, reopen, and ready-for-review events. To
request another review, comment `/ai-review` or `/ai-review run` from an
account with write or admin permission. A manual `workflow_dispatch` accepts a
pull request number, including after a base branch change.

Add `synchronize` to the caller's pull request event types to follow pushes.
`automatic-follow-up-limit` defaults to `2` and accepts `0` to `20`. The limit
allows the first automatic review plus that many follow-ups that leave findings
open. Further push events stop before Git fetch or model calls and skip
publication. Manual dispatch and `/ai-review` comments bypass the limit. A
complete review with no open findings resets it.

Each open finding includes a copyable disposition command. The supported
actions are `false-positive`, `expected`, `accept-risk`, `defer`, and
`duplicate-of <TARGET_ID>`. Closed findings include `reopen`. Put a reason of 1
to 240 Unicode code points on the same line. The next admitted review applies
the disposition.

Only the workflow writes to the pull request comment, and that comment holds
the tool's review state for the pull request. The state survives after the
seven-day Actions artifacts expire.

## Run a local review

The supported toolchain is Bun `1.4.4`. A normal review does not compile Java
code or need a JDK.

```sh
bun install --frozen-lockfile
cp .env.example .env.local
```

Set `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY` in
`.env.local`. Git ignores this file. `REVIEW_MODEL_PROVIDER_ID` is optional and
defaults to `openai-compatible`. `REVIEW_VERIFICATION_MODEL_ID` optionally
selects a second model for verification and rechecks on the same endpoint and
key.

A review sends requests to the configured endpoint and can incur provider
charges. To review the current checkout against `main`, run:

```sh
bun run review -- --base main
```

`--base` is required. `--repo` defaults to the current directory, `--head` to
`HEAD`, and `--out` to a new private directory outside Git checkouts. To name
every path:

```sh
bun run review -- --repo /path/to/repo --base main --head HEAD --out /path/to/new-run-directory
```

An explicit `--out` must be a new directory whose parent exists outside the
target repository. The command reviews committed content. Uncommitted
working-tree edits are not part of the snapshot. It writes the report and
evidence to the run directory, prints one JSON line on stdout, and prints a
summary with the report path on stderr. `--plan` makes no model calls.

Exit `0` covers `complete`, `partial`, and `skipped`. Findings never fail the
command. Exit `1` means the review failed, the history write failed, or the
command was invalid. Check `result.status` and `coverage.json` before you read
zero findings as a clean review. An omitted file, an incomplete file, and an
unverified candidate are different conditions, and
[ENVIRONMENT.md](ENVIRONMENT.md#trace-a-failed-or-partial-review) shows where
to trace each one.

A review is bounded by a 600-second budget. Work that does not finish appears
as a partial status or incomplete coverage. The initial limits in
[review.config.json](review.config.json) are 50 changed text files, 256 KiB of
patches, and 8 MiB of snapshot text. Excluded paths alone still allow a
complete review. Missing or size-limited changed material makes the review
`partial`.

### Plan without a model key

```sh
bun run review -- --plan --base main
bun run src/cli.ts review --plan --repository owner/repo --pr 17
```

Planning applies the same path, patch, and context limits and writes
deterministic JSON with coverage decisions, matched rules, budget counts, and
validated model routes with no secrets. It creates no run directory or
history, rejects `--out`, and needs no API key. Missing route fields appear as
`unconfigured`. Invalid supplied values fail. The pull request form reads
GitHub with `GITHUB_TOKEN` and skips fork, closed, and draft pull requests
before it fetches material. Planning exits `0` for a classified snapshot,
including skips, and `1` for input or transport errors.

## Reports and history

Keep the run directory until you have read the report, and do not rerun into
the same path. [ENVIRONMENT.md](ENVIRONMENT.md#local-review-preparation) lists
every artifact, including `result.json`, `report.md`, the fixed snapshot and
patches, coverage, phase outputs, timing, and usage.

Local reviews append private JSONL history under
`$XDG_DATA_HOME/ai-code-review`, or `~/.local/share/ai-code-review` when
`XDG_DATA_HOME` is unset. `REVIEW_HISTORY_DIRECTORY` selects another absolute
private root. The command creates managed directories with `0700` permissions
and journal files with `0600`, and it rejects roots inside Git checkouts.
[ENVIRONMENT.md](ENVIRONMENT.md#local-durable-history) covers the remaining
rules.

```sh
bun run history -- --limit 20
bun run history -- --run <run-uuid>
bun run history -- telemetry --since 2026-12-01
bun run history -- prune
```

History survives deletion of the run directory. `prune` previews eligible
deletions unless you pass `--apply`. Telemetry summarizes runs and token usage
without changing the journals.

## Scope and permissions

- Review is advisory. The tool does not merge, edit code, generate tests, or
  replace human judgment.
- In GitHub Actions, the review job has repository read access and the model
  key. The publish job has pull request write access and no model key. It
  validates the review result from the review job, checks that the pull request
  still matches the reviewed commits, and updates the comment. A failed run
  preserves the last usable report.
- Hosted review covers collaborator branches in one repository. Fork pull
  requests and cross-repository indexing are outside the current scope.
- Model requests use bounded retries and a shared circuit breaker.
  [ENVIRONMENT.md](ENVIRONMENT.md#prerequisites) gives the request deadlines,
  retry pacing, and breaker rules.

## Where to go next

- [Documentation index](docs/README.md) lists every guide with its audience.
- [ENVIRONMENT.md](ENVIRONMENT.md) covers the toolchain, all commands, model
  settings, artifact fields, history permissions, and failure recovery.
- [CONTRIBUTING.md](CONTRIBUTING.md) describes the development workflow for
  changing this tool, including `bun run verify`.
- [Architecture explanation](docs/architecture-explanation.md) describes
  runtime flows, module ownership, and trust boundaries.
