# Development environment

Supported toolchain, commands, configuration, and operational rules. Source files and configs remain the single source of truth for limits, schemas, and internal behavior.

## Prerequisites

- Local development runs on macOS. The reusable workflow runs on `ubuntu-24.04`.
- Bun `1.4.4` (no separate OpenCode CLI needed).
- `@opencode/sdk` and `@opencode/plugin` pinned to `2.2.7` in `package.json`.
- `javac` and `java` only for the Java toolchain check.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run smoke:sdk
bun run smoke:java
```

## Verification CLI

```sh
bun run verify doctor            # checkout, lockfile, and toolchain (add --live to validate model env format)
bun run verify                   # deterministic default suite (offline, loopback endpoints)
bun run verify --area cli --area snapshot
bun run verify --live            # live model smoke + review acceptance (incurs charges)
```

Available `--area` values are `cli`, `snapshot`, `runtime`, `github`, `java`, `history`, `eval`, and `orchestration`. Each run prints an evidence directory with `summary.json` and logs. See [.claude/skills/verify-ai-code-review/SKILL.md](.claude/skills/verify-ai-code-review/SKILL.md) (also symlinked under `.agents/skills/`) for what each journey covers.

## Model connection

Copy `.env.example` to `.env.local` (ignored by Git):

| Variable | Purpose |
| --- | --- |
| `REVIEW_MODEL_BASE_URL` | Required OpenAI-compatible endpoint base URL. |
| `REVIEW_MODEL_ID` | Required primary model ID. |
| `REVIEW_MODEL_API_KEY` | Required nonempty API key. |
| `REVIEW_MODEL_PROVIDER_ID` | Optional local provider ID (defaults to `openai-compatible`). |
| `REVIEW_VERIFICATION_MODEL_ID` | Optional second model for verification and rechecks on the same endpoint and key. |

To test the live connection directly, run `bun run smoke:model` or `bun run smoke:review`.

## Commands

### Review and planning

```sh
bun run review -- --plan --base <revision>
bun run review -- --base <revision> [--repo <path>] [--head <revision>] [--out <new-dir>]
bun run review -- review --plan --repository <owner/name> --pr <number>
bun run review -- review --repository <owner/name> --pr <number> --config review.config.json --out <new-dir>
```

- `--plan` classifies changes with no model calls, API keys, or file writes.
- PR reviews read `--config` from the target base commit. Local reviews read `review.config.json` from this checkout, and read `REVIEW.md`, `migrationRoots`, and `.review/service-context.json` from the target base commit.
- Exit `0` covers `complete`, `partial`, and `skipped`. Exit `1` means invalid input, review failure, or local history write failure.

### Pin service context

Commit `.review/service-context.json` on the base branch to supply cross-service contracts and edges.

```sh
bun run context:pack --spec service-context-spec.json --out .review/service-context.json
bun run context:pack --spec service-context-spec.json --check .review/service-context.json
```

Only the base-branch bundle is trusted; head changes are excluded from review material, and shared replay exports exclude contract files.

### Local durable history

Local reviews append private JSONL journals under `$XDG_DATA_HOME/ai-code-review/` (or `~/.local/share/ai-code-review/` when unset). Override with `REVIEW_HISTORY_DIRECTORY` (absolute, outside Git checkouts, `0700` if existing, no symlinks).

```sh
bun run history -- --limit 20
bun run history -- --run <run-uuid>
bun run history -- telemetry --since 2026-12-01
bun run history -- prune                    # preview only; add --apply to delete
```

History lives separately from run directories and survives deleting them.

### Evaluations

Run live evaluations only from a clean worktree, with batch outputs outside Git checkouts.

```sh
bun run scripts/freeze-eval-registry.ts
bun run eval -- preflight --suite dev --config evals/configs/baseline.json --out /tmp/eval-new
bun run eval -- --suite dev --config evals/configs/baseline.json --out /tmp/eval-new
bun run eval -- pending --batch <batch-uuid>
bun run eval -- adjudicate --batch <batch-uuid> --input /tmp/decisions.json
bun run eval -- report --batch <batch-uuid> --out /tmp/eval-report-new
bun run eval -- compare --baseline <batch-uuid> --candidate <batch-uuid> --out /tmp/eval-compare-new
```

- Freeze and commit `evals/registry.json` before running either treatment.
- For sequential acceptance runs, reserve slots with `bun run eval -- reserve --suite acceptance --config <path> --slots 2` before opening truth labels, and use `pending --blind` during adjudication.
- External and paired runs use `eval import`, `eval validate-corpus`, `eval external`, `eval freeze-service-context`, and `eval service-context` (run `bun run eval -- --help` for flags).

## Operational rules and troubleshooting

- Keep run directories outside Git checkouts (for example `~/.local/share/ai-code-review/runs/<date>-<case>/`) so SDK tools cannot load ambient `AGENTS.md` files. Do not rerun into an existing output path.
- In GitHub Actions, `.github/workflows/review.yml` is the sole comment writer; `publish` refuses local writes. Regenerate `examples/caller.yml` via `scripts/workflows.ts` whenever the pinned workflow commit changes.
- Actions artifacts are short-lived transport only. Durable PR state lives in the summary comment, and base-branch updates require a manual rerun.
- To diagnose a failed or partial run, inspect `result.json` first, then `manifest.json` and `coverage.json`, `candidates.json` and `verifications.json`, `sessions.json` and `tool-trace.json`, `timing.json` and `usage.json`, and finally `versions.json`.
