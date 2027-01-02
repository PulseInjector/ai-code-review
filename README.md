# ai-code-review

`ai-code-review` reviews pull requests and local branches and reports only findings verified against source evidence. It runs on Bun in GitHub Actions or locally against any OpenAI-compatible chat completions endpoint. It needs no backend server or database.

## How it works

1. **Freeze snapshot.** It pins the base, head, and merge-base commits into a read-only snapshot with numbered patches.
2. **Apply limits and rules.** It enforces `review.config.json` budgets (from the base commit in pull request reviews, or from the tool checkout in local reviews) and loads `REVIEW.md` and optional `.review/service-context.json` from the base commit.
3. **Discover, then verify.** It separates candidate discovery from independent verification, drops ungrounded candidates, and reports at most 5 verified findings.
4. **Track state.** It maintains one summary comment per pull request so finding IDs and dispositions survive after workflow artifacts expire, and it appends local reviews to private JSONL history.

## Quick start

### GitHub Actions

Hosted review supports collaborator branches in the same repository.

1. Open **Settings > Secrets and variables > Actions** and add these settings:

   | Kind | Name | Value |
   | --- | --- | --- |
   | Variable | `REVIEW_MODEL_BASE_URL` | Endpoint base URL |
   | Variable | `REVIEW_MODEL_ID` | Primary model ID |
   | Secret | `REVIEW_MODEL_API_KEY` | Endpoint API key |

2. Copy [examples/caller.yml](examples/caller.yml) to `.github/workflows/review.yml`, and keep the pinned commit SHA on the `uses` line. Add [review.config.json](review.config.json) to the base branch. Optionally add `REVIEW.md` for repository-specific rules.
3. Open a pull request to trigger the first review.

To review new pushes automatically, add `synchronize` to `on.pull_request.types` in your caller workflow. The reusable workflow also accepts these optional inputs:

| Input | Default | Purpose |
| --- | --- | --- |
| `config` | `review.config.json` | Configuration path in the base branch. |
| `model-provider-id` | `openai-compatible` | Local provider identifier for the SDK session. |
| `verification-model-id` | Primary model | Second model on the same endpoint and API key for verification and rechecks. |
| `automatic-follow-up-limit` | `2` | Automatic follow-ups that leave findings open allowed after the initial review, from `0` to `20`, when you enable `synchronize`. |

#### Pull request commands

| Command | Effect |
| --- | --- |
| `/ai-review` or `/ai-review run` | Triggers a manual review for users with write or admin access. Bypasses the automatic follow-up limit. |
| `/ai-review <ID> <action> <reason>` | Applies a disposition on the next admitted review. The reason must be 1 to 240 Unicode code points on one line. |

Supported actions for open findings are `false-positive`, `expected`, `accept-risk`, `defer`, and `duplicate-of <TARGET_ID>`. Closed findings use `reopen`. You can also run `workflow_dispatch` with a pull request number, for example after changing the base branch.

### Local CLI

Local runs require Bun `1.4.4`. Standard reviews do not need a JDK.

```sh
bun install --frozen-lockfile
cp .env.example .env.local
```

Set `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY` in `.env.local`. Optionally set `REVIEW_MODEL_PROVIDER_ID` to override the `openai-compatible` default, or `REVIEW_VERIFICATION_MODEL_ID` to use a second model on the same endpoint and API key.

```sh
# Classify changes without making model calls or needing an API key
bun run review -- --plan --base main

# Review committed changes against main (incurs model charges)
bun run review -- --base main
```

- The command reviews committed Git state only and ignores uncommitted edits.
- Each review prints a run directory containing `result.json`, `report.md`, and `coverage.json`. Pass `--out` to choose a new directory outside the repository.
- Exit code `0` covers `complete`, `partial`, and `skipped`. Findings never fail the command, so check `result.status` and `coverage.json` before treating zero findings as clean. Exit code `1` means the command was invalid, the review failed, or the local history write failed.
- Default size limits in [review.config.json](review.config.json) are 50 changed text files, 256 KiB of patches, and 32 MiB of snapshot text. Each review also enforces a fixed 600-second wall-clock budget and reports at most 5 verified findings.
- Each local review appends to private JSONL history. See [ENVIRONMENT.md](ENVIRONMENT.md#local-durable-history) for lookup, telemetry, and pruning.

## Scope and security

- **Advisory only.** The tool does not merge pull requests, edit code, or generate tests.
- **Least-privilege Actions split.** Both jobs have `contents: read` and `actions: read`. The `review` job adds `pull-requests: read` and receives the model key. The `publish` job adds `pull-requests: write` and receives no model key. The `publish` job checks that the pull request still matches the reviewed commits and preserves the last usable report on failure or skip.
- **Current scope.** Hosted review covers collaborator branches in one repository. Fork pull requests and automatic cross-repository indexing are out of scope.

## Documentation

- [ENVIRONMENT.md](ENVIRONMENT.md) covers full CLI options, artifacts, local history, tracing partial or failed reviews, and [pinning service context](ENVIRONMENT.md#pin-service-context).
- [CONTRIBUTING.md](CONTRIBUTING.md) covers development setup, testing, and the pull request workflow.
