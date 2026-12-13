# Publish comments

The publish command runs inside the review workflow and reconciles exactly one owned bot comment on the PR. It preserves the last usable report across failures and skips, orders publications by workflow run attempt and trigger time, never replaces a newer result, turns a lost comment response into a re-list rather than a duplicate create, and annotates the comment as stale or unconfirmed after a confirmed write. It writes sanitized evidence to `publish-result.json`.

## Sub-features

- `publish-decision` applies the fixed precedence: reject invalid identity, attempt, or package; rebuild only captured unambiguous owned damage; reject unsupported or unsafe state; compare publication order; retain stale results; update `lastReport` only for complete or partial reviews.
- `publish-reconcile` lists all comments with pagination, selects the lowest owned ID as canonical, records duplicates, and never creates when any owned marker exists.
- `publish-uncertain-write` never repeats a POST after an unknown outcome. It re-lists up to three times, adopts a matching comment, and ends with `comment-write-unknown` when none appears. An uncertain PATCH can be confirmed only by the exact target ID and body.
- `publish-postcheck` re-fetches the PR after a confirmed write and annotates stale or unconfirmed freshness while keeping `lastReport` unchanged.
- `publish-comment-state` renders the deterministic body with the marker, bounded state block, at most five issue summaries, and the strict escaper. The state accepts schema version 4 only. Finding IDs retain the generation and allocation counter across replay.

## How to get to it (user POV)

- Run `bun run review -- publish --repository <owner/name> --pr <number> --package <handoff-dir> --review-job-result <success|failure|cancelled|skipped>`.
- Requires an Actions execution context: the full `GITHUB_*` key set, `GITHUB_TOKEN`, `GITHUB_ACTION_PATH`, `REVIEW_PRODUCT_COMMIT`, and `REVIEW_PRODUCT_DIRECTORY`. A local invocation is refused.
- Produces one JSON stdout line (`publication`, `runUrl`, `commentId`, `evidenceDirectory`, and `exitCode`) and `<evidenceDirectory>/publish-result.json`.

## Driving it

Preconditions:

- `bun run verify doctor` passes.
- `bun run verify --area github` runs the GitHub-area test files plus the composite-equivalent Action runner. Those files cover the Action, PR review, handoff, publisher, comment, feedback, churn, state, and workflow paths.

- **Publisher tests.** Most publication tests call `publishReview` with an in-memory GitHub publisher. A first complete publication creates a report and updates that same comment with its confirmed checkpoint. A repeat of the same attempt and digest returns `already-published` with no write. A lost POST response retains the original comment ID after a re-list. An H2 race yields a stale annotation still bound to H1. A missing artifact yields an `artifact-missing` failure note. A corrupt package yields `rejected` with zero writes.
- **Dispatcher boundary.** `src/publish.test.ts` also drives the public dispatcher once. It proves argument parsing, the shared 120-second budget, one JSON stdout line, and exit mapping. The dispatcher builds production dependencies, or injected ones in tests, and calls `publishReview`.
- **HTTP adapter.** `src/github.test.ts` drives `createGitHubPublisher` with a fake fetch. It covers pagination, uncertain responses, permanent statuses, wrong comment fields, oversized bodies, and expired budgets.
- **Marker forgery.** The comment tests prove model text cannot open an HTML comment, forge the marker line, or inject links, commands, or mentions. Extra markers or state blocks make a comment invalid.
- **Proof.** `publish-result.json` carries the precheck, exact intended body digest, report and checkpoint receipts, write intents, re-list attempts, duplicate IDs, and final publication. Token values appear as `[redacted]`.

## Gotchas

- Exit `0` includes `published`, every `retained` reason, stale annotations, and advisory partial and skip outcomes. A retained run may still write one annotation PATCH while exiting `0`. Exit `1` covers a missing artifact, a rejected package, a failed publication, and a failed or red admitted review.
- Ownership requires author ID `41898282`, login `github-actions[bot]`, and type `Bot`. The publisher records a human comment whose first line is the marker, but never updates it.
- At most three mutations per invocation cover the report, checkpoint, and annotation. A complete run confirms the report before it writes a separate checkpoint. An uncertain mutation uses at most three complete listings and is not resent. A deleted captured comment requires a new review.
- `lastReport` is immutable during failed and skipped publication. A metadata overflow rejects before writing rather than shrinking a retained report.
- Comment byte caps: 16 KiB decoded state, 21,848 encoded state, 32,000 visible bytes, 60,000 total body bytes, and 40,000 total Unicode code points. Oversized content shrinks summaries in descending ordinal and field order, then converts citations to artifact digests.
- Publishing is single-writer by context. The workflow must be the current `in_progress` attempt before every report write.
- An evidence file over 1 MiB throws; no `publish-result.json` or stdout JSON is produced for that case.

## Feedback and automatic-run limits

A review comment can contain one feedback command with a full finding ID and one reason of 1 to 240 Unicode code points on the same line:

```text
/ai-review <FINDING_ID> false-positive <reason>
/ai-review <FINDING_ID> expected <reason>
/ai-review <FINDING_ID> accept-risk <reason>
/ai-review <FINDING_ID> defer <reason>
/ai-review <FINDING_ID> reopen <reason>
/ai-review <FINDING_ID> duplicate-of <TARGET_ID> <reason>
```

The actor must have effective write or admin permission, verified against the returned GitHub user ID. The next admitted automatic or active review applies feedback. An exact `/ai-review` or `/ai-review run` comment starts an active review. A failed comment or permission read stops analysis and preserves the prior comment. Known malformed or unauthorized commands are reported without blocking unrelated work.

Human closure leaves the code assessment unchanged. Deferred findings remain due. Closed findings leave routine rechecks. Discovery still matches new candidates against all retained records. A code-fixed recurrence requires independent verification before the original ID reopens.

The `automatic-follow-up-limit` input defaults to `2` and accepts `0` to `20`. The initial automatic run plus that many unconverged follow-ups may run. Excess synchronize runs stop before Git fetch or model calls and skip publication with zero comment writes. Manual dispatch and active commands bypass this pause. A complete report with no open findings resets the counter. The counter lives in the version 4 comment state. Paused and ignored events do not start a review or a publication.

## Recovery and capacity

- **Recovery.** The dispatcher and publisher tests cover first use, damaged-state replacement on the same comment, exact replay, deletion, rejected unsupported or foreign state, ambiguous ownership, and unavailable input. Feedback for a foreign generation does not apply.
- **Capacity.** Tests cover both exact whole-body limits, 30-day compaction, retained duplicate links and reopening, and report or checkpoint overflow without a second comment. Publication evidence names the failing stage.

The workflow is the only comment writer for a repository and a pull request. The publish command refuses local writes. These are injected adapter observations, not hosted GitHub acceptance evidence.
