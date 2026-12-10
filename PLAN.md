# Project plan

This plan defines the review tool's scope, implementation order, and
acceptance criteria for each feature segment. `CONTRIBUTING.md` covers the
change workflow. `ENVIRONMENT.md` covers the toolchain, commands, and model
configuration.

The "Current state" section records segment progress. Pull requests targeting
`main` record their own status, checks, and review outcomes.

## Current state

Segment 1, one complete local review, is merged through pull requests #3 and #5.
Live acceptance passed on 2026-11-18 on the defect, guarded, and
incomplete-material cases.

Segment 2, reliable feedback on a PR, is merged through pull request #15 on
2026-11-22. Deterministic GitHub verification passes; hosted live acceptance
remains in Issue #14. See [docs/segment-2-design.md](docs/segment-2-design.md).

Segment 3, incremental review and finding follow-up, is merged through pull
request #19 on 2026-12-06. Deterministic verification and both live acceptance
layers passed on 2026-12-05 against `8cc0997`. See
[docs/segment-3-design.md](docs/segment-3-design.md).

Segment 4, local JSONL history, orchestration, and eval-driven tuning, is
merged into `main` in pull request #21 (`846815e`). The frozen outcome keeps
monolithic discovery and the primary route, restores the verification prompt,
and marks the independent acceptance suite `acceptance-observed` after 36/36
reviews passed. [docs/segment-4-design.md](docs/segment-4-design.md) owns the
checkpoint changelog and result links.

Segment 5 implementation and release acceptance are complete on
`feat/segment-5`, pending integration review. C1–C3 deterministic checks, C4
documentation, the complete offline suite, local live checks, and the pinned
`v1.0.0` hosted lifecycle passed. See [the Segment 5 design](docs/segment-5-design.md)
and [release verification record](docs/segment-5-release-results.md).

## Goal and scope

Ship a CI-native, zero-backend AI code review product that developers can run
locally from the CLI or add directly to a GitHub repository. A developer pushes
changes and receives a quiet, high-signal report of functional defects backed
by fixed-snapshot code evidence. After a fix or an optional written disposition,
the next review follows up on the same numbered issue. Locally, every review and
evaluation run appends durable JSONL history for inspection, replay, and
comparison.

The delivery includes the review program, an Action with a reusable workflow,
the JSONL history store, prompts and orchestration, fixed cases with an eval
program, core-capability documentation, and verified release workflows.

### Foundational architecture

The product runs locally through the CLI or inside GitHub Actions with local
append-only JSONL history. It uses no standalone backend or database server:

- **Shared read-only snapshot material.** Each run freezes `base`, `head`, and
  `mergeBase` commits and exports text snapshots, numbered per-file diffs, and
  explicit base `REVIEW.md` rules once onto disk outside the target repository.
  Discovery, specialists, rechecks, and verification read this shared material
  without copying full PR diffs into every prompt.
- **Independent verification and quiet reporting.** Candidate discovery never
  shares its reasoning chain with verification. Program validation checks exact
  fixed-snapshot citations before publication.
- **Dual-tier persistence without a database server.**
  - **PR-scoped state on GitHub.** One canonical PR summary comment stores
    bounded, strictly versioned embedded state that survives after 7-day
    Actions artifacts expire. Artifacts (`handoff`, `replay-export`,
    `publish-evidence`) carry single-run transport and diagnostics only; never
    use them to recover PR state.
  - **Local durable history.** Local `review` and `eval` runs append structured
    JSONL records under a user-local data directory outside any target
    repository. Review journals are retention-managed; evaluation journals stay
    pinned.
- **Bounded PR-comment state and an I/O-free core.** Domain state reducers and
  review orchestration perform no GitHub or storage I/O, keeping state
  transitions deterministic and testable in memory. Every persisted format
  keeps one current schema and fails closed on an unsupported version.

The scope is fixed to collaborator branches in one repository and ordinary
functional correctness, with a self-built Java repository for acceptance.
TypeScript orchestrates the product, OpenCode v2.2.7 runs the model and tool
loop, and GitHub Actions runs the hosted workflow.

The first release assists human review and is not a merge gate. Automatic
fixes, generated tests, production monitoring, fork PRs, multi-model voting,
cross-repository indexing, and a standalone backend are out of scope. When
reviewing a user PR, the product reads code and existing tests only.

## Verified technical baseline

The technical baseline comes from direct inspection of the local `opencode`
checkout on 2026-11-13 at tag v2.2.7, commit
`fedc6f208aa2bd54c1019227214568083f6380ad`. The product uses
`@opencode/sdk@2.2.7`; the older `@opencode-ai/sdk/v2` entry was replaced in
Segment 1. The source, official documentation in that repository, and npm
metadata support the embedded integration; third-party examples were excluded
because they mix versions.

## Segment overview

The product is unreleased. Implement the target contracts directly and update
internal callers and fixtures together. Do not add converters, parallel paths,
or fields solely for earlier development data. Retain schema versions and
strict validation, and fail closed on an unsupported version. If a later change
affects released data, derive migration needs from users' retention needs.

Build the segments in order. Each states its goal, steps, and acceptance. Later
segments reuse the earlier entry points.

| Order | Deliverable |
| --- | --- |
| 1. One real review locally | Fixed commits, shared read-only snapshot, tool-assisted reading, discovery and independent verification, a local report, and a replayable run. |
| 2. Reliable feedback on a PR | Automatic and manual triggers, two-job trust boundary, one summary comment, failure and partial feedback, stale handling, and retries. |
| 3. Incremental review and fix follow-up | Stable finding IDs, incremental checkpoints, due open rechecks, separate code and tracking state, capacity limits, and recovery (completes the PR-comment state machine). |
| 4. Local JSONL history, orchestration, and eval-driven tuning | Local append-only JSONL run history, fixed-case evals, paired verification control, concurrent specialist discovery with change tiering, prompt tuning, tiered-model comparison, and loop guardrails. |
| 5. Core hardening, onboarding polish, and release | Core runtime reliability fixes (bounded read pagination and three-level request deadlines), PR onboarding and interaction fixes, lightweight CLI defaults, core-capability documentation, and two-step SHA-pinned release verification. |

## Segment 1: one real review locally (completed)

The goal was one local review from a repository and a base and head commit: a
report with triggers, consequences, code locations, and unreviewed scope. The
acceptance boundary required one cross-file defect, one protected normal
change, and one insufficient-material case end to end.

Checkpoints ran in order: cases and contracts, input and snapshots, controlled
model runtime, discovery and verification, then the review command and report.
Live acceptance passed on 2026-11-18, and the segment is merged in pull
requests #3 and #5. It has no separate design document; its runtime and CLI
contracts live in [ENVIRONMENT.md](ENVIRONMENT.md) and the code.

## Segment 2: reliable feedback on a PR (completed)

The goal was automatic review on PR open, update, reopen, or ready, plus manual
reruns, with progress in Actions and one summary comment. Failure, partial
completion, and stale results had to be distinguishable; every run reviewed the
full PR.

The scope covered the live PR entry, the two-job workflow with a read-only
review job and a comment-write publish job, one validated handoff package,
state-to-feedback mapping, deterministic rendering, and stale handling for
continuous pushes. Its checkpoint sequence is in
[docs/segment-2-design.md](docs/segment-2-design.md). The acceptance boundary
covered real defect and normal PRs, reruns, failure and partial comments,
failed jobs, stale pushes, lost create responses, and corrupt packages. The
segment is merged in pull request #15 on 2026-11-22; deterministic GitHub
verification passes and hosted live acceptance remains in Issue #14.

## Segment 3: incremental review and finding follow-up (completed)

The goal was stable finding identities, confirmed incremental checkpoints,
due-finding rechecks, authorized dispositions, capacity limits, and
damaged-state recovery. Checkpoints ran in order: state and publication, scope
selection, shared budgets and rechecks, feedback and matching, then capacity
and recovery.

The acceptance boundary combined deterministic checks with two live layers:
seven local live-model runs for the full A/B finding lifecycle, then three
hosted Actions calls for pinned workflow execution, real permission reads, and
incremental publication. Both layers passed on 2026-12-05 against `8cc0997`;
the design and
[accepted candidate record](docs/segment-3-design.md#accepted-candidate) fix the
tested Action and workflow references. The segment is merged in pull request
#19 on 2026-12-06.

## Segment 4: local JSONL history, orchestration, and eval-driven tuning (completed)

The goal was durable local history for reviews and evaluations, one-command
replay of fixed cases, and measured evidence for architecture, prompt, and
model-routing decisions. A simpler configuration wins when added cost or
latency does not improve measured quality.

The checkpoints ran in order: C1 local JSONL store, retention, and the `history`
CLI; C2 eight Java families, 24 fixed snapshots, and separated truth labels; C3
frozen batches, DAG adjudication, and pure metrics; C4 shared engine, build
boundary, and Control A; C5 per-phase model routing, fingerprint v2, and
manifest v3; C6 concurrent specialist discovery and Control B; C7 Mode 1
triggers, active comments, and the `CommentState` v3 churn guardrail; C8 token
accounting, the prompt treatment, the three-route comparison, and independent
acceptance.

The acceptance boundary was deterministic checks per checkpoint, live
development batches for Control A and Control B, hosted acceptance for C7, and
the C8 independent acceptance batch. C8 rejected the prompt treatment after
five known-defect misses, restored the original prompt, kept the primary route
because both challenger comparisons were inconclusive, and passed 36/36
acceptance reviews with all 12 known defect instances found and no displayed
alerts on 24 normal or fixed observations. The suite is marked
`acceptance-observed` and cannot serve as unseen evidence for later tuning.

Control B and the tiered route did not beat their baselines, so monolithic
discovery and the primary model remain the defaults. The segment is merged into
`main` in pull request #21 (`846815e`).
The checkpoint changelog, contracts, and verification matrix are in
[docs/segment-4-design.md](docs/segment-4-design.md), with frozen records in
[Control A](docs/segment-4-control-a-results.md),
[Control B](docs/segment-4-control-b-results.md),
[C7](docs/segment-4-c7-results.md), and
[C8](docs/segment-4-c8-results.md).

## Segment 5: core hardening, onboarding polish, and release

[docs/segment-5-design.md](docs/segment-5-design.md) owns the detailed contracts,
invariants, and checkpoint evidence for Segment 5. This section owns scope,
checkpoint order, and acceptance criteria.

### Goal

Ship the first clean, reproducible open-source release (`v1.0.0`) of this
zero-backend, CI-native AI code review product. Close the remaining Segment 4
core runtime reliability and PR onboarding defects, reduce local CLI and Action
setup friction, showcase the system's verified core capabilities and
architecture clearly in `README.md` and `docs/`, and prove the final two-step
SHA-pinned release across deterministic checks, local live-model smoke, and a
real GitHub Actions PR lifecycle.

This plan removes all fictional external-user trial, roleplay, and online
trial-window statistics requirements; release verification uses standard
open-source deterministic checks, local live smoke runs, and one hosted PR
verification loop.

### Steps

1. **C1 — Core runtime reliability hardening.** Separate self-describing `read`
   pagination from runtime read-budget clipping and line truncation in
   `src/runtime/context-limits.ts` so bounded slice reads do not downgrade
   complete runs to `partial` or block incremental checkpoints. Decouple
   per-attempt 60-second request deadlines from the immutable session/phase
   deadline in `src/runtime/request-policy.ts`, add structured SDK-derived
   `failureClass` on `RequestRecord`, and update the TLA+ formal model
   (`RequestPolicy.tla`, `ConcurrentSessions.tla`), sensitivity mutations
   (`scripts/check-request-policy-model.ts`), and the `verify-request-policy`
   skill.
2. **C2 — PR onboarding, workflow, and interaction fixes.** Fix preflight
   failure visibility in `src/action-entry.ts` by stopping pre-writes of
   `admission=pause` or `admission=ignore` and emitting sanitized `::error::` and
   Step Summary output so `publish` surfaces failures on the canonical PR comment
   without altering the two-job trust boundary. Make `REVIEW_MODEL_PROVIDER_ID`
   and `model-provider-id` optional with default `openai-compatible`. Widen
   `examples/caller.yml`'s `issue_comment` coarse gate to
   `startsWith(github.event.comment.body, '/ai-review')` backed by
   `src/feedback.ts`. Render single-line copyable disposition commands beside
   open findings in `src/finding-report.ts`, and add mechanical 40-character SHA
   pin verification across `action.yml`, `.github/workflows/*.yml`, and
   `examples/caller.yml` in `scripts/workflows.test.ts`.
3. **C3 — Lightweight local CLI ergonomics.** Keep `--base` explicit while
   defaulting `--repo` to the current working directory, `--head` to `HEAD`,
   and `--out` to a fresh private directory under `<storeRoot>/runs/` outside
   Git checkouts (preserving full 4-flag backward compatibility). Surface
   actionable, secret-free model-configuration diagnostics and a concise `stderr`
   run summary while keeping `stdout` strictly single-line JSON.
4. **C4 — Core-capability documentation, A-then-B release pinning, and release
   verification.** Rewrite `README.md` leading with verified core capabilities
   (CI-native OpenCode orchestration, shared read-only snapshot and per-file diff
   directory, independent verification and fixed-snapshot citation validation,
   incremental re-review and convergence guardrail, and the verified 36/36
   acceptance results) alongside concise architecture rationale, storage
   boundaries, and known limits. Add `docs/README.md` as the documentation index
   and append compact debugging-map and trust-boundary tables to
   [docs/architecture-explanation.md](docs/architecture-explanation.md). Align
   [ENVIRONMENT.md](ENVIRONMENT.md) and `.env.example`. Ship the two-step
   A-then-B SHA-pinned release (`v1.0.0`), run full offline verification, local
   live-model smoke, and one hosted GitHub Actions PR lifecycle (auto-review on
   PR open/ready, preflight failure/recovery, fix + `/ai-review` recheck,
   finding disposition, and manual `workflow_dispatch`), and record the release
   SHAs, tag, and live PR example link.

### Non-goals

- No external-user recruitment, roleplay, or online trial-window saved-hours
  statistics.
- No reopening of Segment 4's `acceptance-observed` suite or C-layer eval
  metrics and cache-aware pricing rework (documented concisely under known
  limits).
- No `--preview` CLI dry-run flag, mid-stream SSE idle timeout, standalone
  binaries or Docker images, backend server, fork PRs, or `src/` directory
  restructuring.

### Acceptance

| Input or action | Expected result | Evidence |
| --- | --- | --- |
| Bounded `read` pagination vs. hard read-budget/line truncation, plus a stalled attempt-1 retry within remaining phase budget. | Normal paginated slice reads stay `complete` without `pending` pages, hard truncation still downgrades to `partial`, and attempt-2 retry gets a fresh 60s request deadline bounded by phase deadline. | Unit tests, scripted-provider runtime tests, `bun run scripts/check-request-policy-model.ts`, and `bun run verify --area runtime`. |
| PR preflight configuration failure, whitespace-tolerant `/ai-review` comment, optional `model-provider-id`, open-finding disposition copy block, and pinned workflows. | Preflight errors surface in Actions annotations and the canonical PR comment, `/ai-review` with trailing whitespace triggers active review, omitting `model-provider-id` defaults cleanly, open findings include valid single-line commands, and all `uses:` entries pass 40-char SHA verification. | `src/action-entry.test.ts`, `src/finding-report` / `src/comment.test.ts`, `scripts/workflows.test.ts`, and `bun run verify --area github`. |
| Local CLI invocation with `--base` only (default `--repo`, `--head`, `--out`), legacy 4-flag invocation, and missing model configuration. | Minimal and legacy forms both succeed, auto-created `--out` sits privately outside Git checkouts, missing config prints secret-free guidance naming only variable names, `stdout` emits one JSON line, and `stderr` prints a compact summary. | `src/cli.test.ts`, `src/local-store.test.ts`, and `bun run verify --area cli --area snapshot`. |
| Complete offline release verification and local live-model smoke after final C4 code/doc changes. | Toolchain doctor, typecheck + boundary checks, full unit/integration verification, TLC request-policy checks, live model smoke, and 3-case local live review acceptance all exit `0`. | `bun run verify doctor`, `bun run verify`, `bun run scripts/check-request-policy-model.ts`, `bun run smoke:model`, and `bun run smoke:review`. |
| Two-step A-then-B pinned `v1.0.0` hosted GitHub Actions PR lifecycle on a real PR. | PR open/ready posts canonical findings, a preflight failure is visible and recoverable, a push + `/ai-review` recheck converges open findings, a disposition command applies, `workflow_dispatch` reruns without duplicate comments, and `README.md` records the `v1.0.0` SHAs and live PR link. | Release commit SHAs A and B, tag `v1.0.0`, workflow run URLs, canonical PR comment ID, and updated `README.md`. |

### Entry constraints from Segment 4

- Current workflow and caller pins remain at the C7 hosted-acceptance baseline
  (`12597ef` and `9397ac5`), which predates C8's token-accounting fix
  `c447411`. C4's two-step A-then-B release pin must advance past C8 and all
  Segment 5 changes.
- Segment 4's independent acceptance set is marked `acceptance-observed` and
  cannot serve as unseen evidence for post-Segment 4 prompt or routing tuning.
- `evals/prices.json` has no dated prices and settled input merges cache
  tokens; cost remains `unavailable` in eval metrics until cache-aware pricing
  or gateway billing rates exist.

The full technical handoff is in
[the Segment 4 design](docs/segment-4-design.md#12-handoff-to-segment-5-frozen-baseline-and-known-limits).

## Maintaining this plan

Keep source, tests, prompts, fixed fixtures, and truth labels in the
repository; keep run artifacts outside it. This plan defines scope, order,
dependencies, and acceptance criteria. Each segment design describes its
implementation, and each pull request records its checks, review outcome, and
status. Link to those records rather than duplicating them here.

Once a completed segment has its design document, keep its entry here as a
short summary of scope, checkpoint order, acceptance boundary, status, and
links. Do not duplicate design details. Segment 1 has no separate design
document, so its contracts live in `ENVIRONMENT.md` and the code.

When implementation differs from a step written here, update the step in the
same pull request. When a segment finishes, move its state into "Current state"
and cite the pull request.
