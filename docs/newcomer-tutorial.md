# Run and debug ai-code-review

Use the local verification CLI to check the product without a model request. A provider-backed review uses the same public review command, but it requires model configuration and can incur charges.

## Check the local environment

From the repository root, install the locked dependencies with `bun install --frozen-lockfile` if they are missing. Then run the environment check and CLI journey:

```sh
bun run verify doctor
bun run verify --area cli
```

The doctor checks Bun, locked dependencies, Git, Java, `javac`, and the checkout. The CLI journey exercises the public review command on disposable Git repositories. It checks command help, invalid revisions, unchanged commits, and a no-model path. It prints a new evidence directory and a passing result when those checks succeed.

To check snapshot and coverage behavior, run:

```sh
bun run verify --area snapshot
```

To check the PR handoff, artifact admission, comment reconciliation, and composite Action journeys with local adapters, run:

```sh
bun run verify --area github
```

The full local suite also checks type safety, tests, SDK startup and shutdown, and the Java fixture:

```sh
bun run verify
```

The local verifier uses temporary repositories and scripted adapters. It does not contact a live model or GitHub service. Read the printed evidence directory's `summary.json` to see each check and command exit code.

## Run a local review

The public local command reviews two fixed Git revisions and writes a new run directory:

```sh
bun run review -- --repo /path/to/repository --base <base-sha> --head <head-sha> --out /path/to/new-run
```

Use full commit IDs for `--base` and `--head`. Create the output directory's parent first. The output directory must not exist, and it must be outside the target repository. The command resolves revisions to commit IDs before preparing the review material.

An unchanged range makes no model request. A range with included changes needs all four `REVIEW_MODEL_*` settings described in [the environment guide](../ENVIRONMENT.md#model-connection). A model-backed run can incur provider charges. Do not run it until the owner has authorized the configuration and the run limits.

## Trace a failed result

Keep the evidence directory from the command. Do not rerun into the same output path. Start with the product run's `result.json` and check `status`, `stageErrors`, and `coverage`. Exit code `0` does not mean that every review completed. The command also returns `0` for `partial` and `skipped` results.

Use these files to identify where the result changed:

1. Read `manifest.json` and `coverage.json` to see the fixed commits, included files, omitted files, and coverage limits.
2. Read `candidates.json` and `verifications.json` to see discovered findings and their independent verification decisions.
3. Read `sessions.json` and `tool-trace.json` to inspect the model sessions, tool reads, and submitted results.
4. Read `timing.json`, `usage.json`, and `cleanup.json` to check the deadline, settled usage, and worker shutdown.
5. Compare the run's configuration and prompt hashes in `versions.json` before comparing it with another run.

The run directory also contains `report.md` for the human-readable result. The fixed snapshot and numbered patches live under `material/`. Treat a missing file, an omitted file, an unverified candidate, and a failed runtime phase as different conditions. Do not infer a complete review from a report with no findings.

For a verifier failure, use the verifier's own `summary.json` and the named command's `.stdout.txt` and `.stderr.txt` files. Preserve the evidence before another run. [The verification skill](../.claude/skills/verify-ai-code-review/SKILL.md) describes the evidence contract and the limits of each area.

## Start Segment 3

Check the checkout before you work:

```sh
git status --short --branch
git rev-parse HEAD
```

The recorded starting branch is `feat/segment-3`. Recheck the branch and commit because the checkout can change after this guide was written. Read [the repository rules](../AGENTS.md), [the contributing workflow](../CONTRIBUTING.md), [the product plan](../PLAN.md#segment-3-incremental-review-and-fix-follow-up), and [the Segment 3 delivery plan](segment-3-delivery-plan.md).

The first change is a design document, not a source patch. Inspect `src/comment.ts` to confirm that published state still uses schema version 1. Then write `docs/segment-3-design.md`. Use the baseline, proposed behavior, caller-visible flow, data contracts, ownership, and trust boundaries required by `AGENTS.md`. Also document failure and recovery behavior, acceptance evidence, tradeoffs, and checkpoint order.

The delivery plan starts implementation only after design review and approval. Its first checkpoint adds versioned state and stable finding identity across review, handoff, rendering, and publication. Keep unresolved product preferences visible for the owner. Do not begin the later scope, recheck, feedback, or recovery checkpoints before their dependencies pass.
