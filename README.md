# ai-code-review

`ai-code-review` reviews pull requests and local branches and reports only findings verified against source evidence. It runs on Bun in GitHub Actions or locally against any OpenAI-compatible chat completions endpoint. It needs no backend server or database.

## How it works

1. **Snapshot.** It pins the base, head, and merge-base commits into a read-only snapshot.
2. **Rules and limits.** It applies `review.config.json` limits and repository rules from `REVIEW.md`.
3. **Discover and verify.** It runs candidate discovery and verification separately, drops ungrounded candidates, and reports at most 5 verified findings.
4. **State tracking.** It keeps one summary comment per pull request so finding IDs and review decisions persist across runs.

## Quick start

### GitHub Actions

Hosted review covers collaborator branches in one repository.

1. Open Settings > Secrets and variables > Actions and add these values:

   | Kind | Name | Value |
   | --- | --- | --- |
   | Variable | `REVIEW_MODEL_BASE_URL` | Endpoint base URL |
   | Variable | `REVIEW_MODEL_ID` | Primary model ID |
   | Secret | `REVIEW_MODEL_API_KEY` | API key |

2. Copy [examples/caller.yml](examples/caller.yml) to `.github/workflows/review.yml` and keep the pinned commit SHA on the `uses` line. Add [review.config.json](review.config.json) to the base branch, and optionally add `REVIEW.md` for repository-specific rules.
3. Open a pull request to start the first review.

Comment `/ai-review` to trigger a manual review, or `/ai-review <ID> <action> <reason>` to record a decision on a finding. Add `synchronize` to `on.pull_request.types` in your caller workflow to review new pushes automatically. See [.github/workflows/review.yml](.github/workflows/review.yml) for optional workflow inputs and defaults.

### Local CLI

Local runs require Bun `1.4.4`.

```sh
bun install --frozen-lockfile
cp .env.example .env.local
```

Set `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY` in `.env.local`. See [ENVIRONMENT.md](ENVIRONMENT.md#model-connection) for optional variables.

```sh
# Classify changes without model calls or an API key
bun run review -- --plan --base main

# Review committed changes against main (incurs model charges)
bun run review -- --base main
```

- The CLI reviews committed Git state and ignores uncommitted edits.
- Each run prints an output directory with `result.json`, `report.md`, and `coverage.json`.
- Exit code `0` covers `complete`, `partial`, and `skipped`, and findings never fail the command. Check `result.status` and `coverage.json` before treating zero findings as clean.

## Scope and security

- **Advisory only.** The tool never merges pull requests, edits code, or generates tests.
- **Two-job Actions split.** The `review` job receives the API key and reads pull requests. The `publish` job receives no API key and checks that the reviewed commits still match the pull request before updating the comment.
- **Out of scope.** Fork pull requests and automatic cross-repository indexing are not supported.

## Documentation

- [ENVIRONMENT.md](ENVIRONMENT.md) covers CLI flags, artifacts, local history, and [pinned service context](ENVIRONMENT.md#pin-service-context).
- [CONTRIBUTING.md](CONTRIBUTING.md) covers development setup, verification, and the pull request workflow.
