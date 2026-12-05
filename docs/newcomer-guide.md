# Prepare to contribute in three hours

This guide helps a senior engineer run ai-code-review, trace a failed result, understand the CI-native and local-JSONL architecture, and pick up current development cleanly.

## Follow the three-hour route

1. **0:00-0:45. Run the local product checks.** Follow the [run and debug tutorial](newcomer-tutorial.md). Start with `bun run verify doctor` and `bun run verify --area cli`. These commands need no provider credentials and make no live model or GitHub calls.
2. **0:45-1:25. Trace a result.** Use the tutorial to inspect the verification evidence and learn which product artifacts distinguish a partial review from a failed review.
3. **1:25-2:05. Read the architecture explanation.** Follow the local command, GitHub two-job workflow, shared read-only snapshot, and dual-tier storage boundaries in [the architecture explanation](architecture-explanation.md).
4. **2:05-3:00. Inspect active segment work.** Read [PLAN.md](../PLAN.md#current-state) and [the Segment 3 design](segment-3-design.md#checkpoint-5-capacity-rebuild-and-the-complete-lifecycle) to see what Checkpoints 1 through 4 already implement (`src/state.ts`, `src/comment.ts`, `src/scope.ts`, `src/rechecks.ts`, `src/feedback.ts`), what Checkpoint 5 finishes, and how Segment 4 shifts focus to local JSONL history, concurrent specialist discovery, and eval-driven tuning.

## Know the current status

Check `git status --short --branch` and `git log -n 5 --oneline` first so you verify the live checkout. As of the `feat/segment-3` checkpoint state:

| Status | Summary |
| --- | --- |
| Merged on `main` | Segment 1 passed live acceptance on 2026-11-18 (PRs #3, #5). Segment 2 merged on 2026-11-22 (PR #15) with passing deterministic GitHub verification (hosted live acceptance tracked in issue #14). |
| Implemented on `feat/segment-3` | Segment 3 Checkpoints 1 through 4 (`779ce21`, `d63f9a1`, `66c0197`, `cc95829`): comment state format (`schemaVersion: 2`), confirmed report and checkpoint publication, incremental scope selection, shared 600-second budget and recheck scheduler, authorized PR feedback, and retained-finding matching. |
| Pending | Segment 3 Checkpoint 5 (30-day closed-history compaction, 40k-code-point / 60k-byte capacity enforcement, damaged-state recovery, and two-layer live acceptance `L1`–`L7` + `G1`–`G3`). Segment 4 (local append-only JSONL history, fixed-case evals, concurrent specialist discovery experiment, prompt and tiered-model tuning) and Segment 5 (versioned release and frictionless independent onboarding). |

Run `bun run verify doctor`, `bun run verify`, and `bun run verify --area github` on your checkout to confirm the deterministic baseline before making changes. Local deterministic checks do not substitute for provider-backed or hosted GitHub evidence.

## Use the right plan

- [The newcomer tutorial](newcomer-tutorial.md) covers running, verifying, and diagnosing the product.
- [The architecture explanation](architecture-explanation.md) explains the current modules, trust boundaries, and storage boundaries.
- [The Segment 3 design](segment-3-design.md) defines Segment 3 contracts, checkpoints, and two-layer live acceptance.
- [PLAN.md](../PLAN.md) is the authority for the foundational architecture, segment order, Segment 4 and Segment 5 scope, and acceptance criteria.

When a design leaves a product choice open, write the question down for the product owner instead of turning an unresolved preference into an implementation assumption.
