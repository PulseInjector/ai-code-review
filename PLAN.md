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

Segment 4, local JSONL history, orchestration, and eval-driven tuning, has
Checkpoints C1 through C8 complete on `feat/segment-4` and awaits integration
review and merge in pull request #21. The frozen outcome keeps monolithic
discovery and the primary route, restores the verification prompt, and marks
the independent acceptance suite `acceptance-observed` after 36/36 reviews
passed. [docs/segment-4-design.md](docs/segment-4-design.md) owns the checkpoint
changelog and result links.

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
program, onboarding docs, and one independent user trial.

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
| 5. Release and frictionless independent onboarding | A versioned release, zero-command default onboarding UX, one independent user trial, measured results, and the documented storage boundary. |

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
discovery and the primary model remain the defaults. The segment is complete on
`feat/segment-4` and awaits integration review and merge in pull request #21.
The checkpoint changelog, contracts, and verification matrix are in
[docs/segment-4-design.md](docs/segment-4-design.md), with frozen records in
[Control A](docs/segment-4-control-a-results.md),
[Control B](docs/segment-4-control-b-results.md),
[C7](docs/segment-4-c7-results.md), and
[C8](docs/segment-4-c8-results.md).

## Segment 5: release and frictionless independent onboarding

The Segment 5 design document does not exist yet. This section remains the
authority for scope and acceptance.

### Goal

A person who never worked on this project, with repository configuration
permission, onboards against a fixed version in minutes using the Mode 1
default workflow. The person receives a report on PR open or ready, pushes a
fix and triggers an `/ai-review` recheck, optionally enables `synchronize`
follow-ups with the churn guardrail, optionally exercises a disposition
command, and recovers from a failure. The maintainer holds one complete release
and trial record, measured from this release and trial.

### Steps

1. Polish the onboarding interface and release a fixed version. Complete
   `README.md`, `examples/caller.yml`, and a configuration sample. Lead with the
   Mode 1 loop: copy `caller.yml`, set the model key and variables, open a PR or
   mark it ready, read 1 to 5 verified findings, push a fix, and comment
   `/ai-review` for a recheck. Document the `synchronize` opt-in with
   `automatic-follow-up-limit`, the `/ai-review <FINDING_ID> ...` disposition
   commands with ready-to-copy examples beside open findings, and the triggers,
   budget, caller-pays cost, common configuration errors, and rerun path. Link
   [ENVIRONMENT.md](ENVIRONMENT.md) for command details and local history
   pruning. State the storage boundary once: PR state in one canonical comment,
   Actions artifacts as short-lived transport, local JSONL outside target
   repositories, and no standalone backend. Ship and verify Action version A,
   then reusable workflow version B that references A; callers pin B to a commit
   SHA, and every third-party Action pins to a reviewed commit. The release pins
   Bun, the OpenCode packages, the lockfile, the prompts, and the default model
   configuration. Before release, run the regression and one full loop on a
   real PR, and save the tag, SHA, and results.

2. Complete one independent onboarding and fix. The user configures the secret
   and model in their own Java repository, adds the caller workflow, opens a
   defect PR, reads the report, commits a fix or a fixed-format disposition,
   triggers the recheck through `/ai-review` or automatic push when
   `synchronize` is enabled, and reruns once with `workflow_dispatch`. Record
   the onboarding window, help requests, configuration failure points, and the
   final report. This is separate from single-review latency; the developer
   provides docs and answers only. Only independent completion counts, and a
   developer demo does not substitute.

3. Fix one round from real feedback and regress it. Pick one real problem from
   the trial and thread one run ID through the snapshot, the candidates, the
   verification, the state merge, and the publishing. With no
   offline-versus-live gap, exercise the diagnosis path with a clearly labeled
   drill and never write it up as a real user incident. Fix the module that owns
   the root cause, add the case to the development regression, rerun the
   affected cases, and release the revision. Do not change the prompt, the
   model, and the publishing logic at once over one feedback, or the cause is
   lost.

4. Produce measured conclusions from the raw records. The window runs from the
   release candidate's first onboarding test to the end of this trial round.
   Record the dates, repositories, deduplicated PR count, snapshot count, and
   run count. Quality uses the Segment 4 adjudicated cases. Online coverage is
   the share of in-scope PRs whose latest matching snapshot has a complete
   report at observation time. Feedback latency runs from trigger to successful
   report write, split into queue, prepare, analyze, and publish. Failed,
   cancelled, and stale requests report their own terminal state and latency,
   and their cost counts too. Adoption and fixes count only with an explicit
   disposition and enough observation time; `defer` is not a code fix. Without
   a comparable human-review experiment, never claim saved hours. A small
   sample reports raw counts and medians, not a team-wide gain.

### Acceptance

| Input or action | Expected result | Evidence |
| --- | --- | --- |
| The user onboards from an empty configuration against the pinned SHA. | Without touching the product source, the user receives a first valid report for the current commit. | The caller workflow, versions, configuration records, and the first report. |
| The user commits a fix, adds a disposition, and reruns manually. | The original number is rechecked, the disposition applies, and a rerun never creates a duplicate summary comment. | PR commits, replies, state, and comment IDs. |
| The user hits a configuration, model, or publishing failure and recovers by the docs. | The error source and the rerun entry are findable, and the last result and current state stay clear. | Help requests, failure points, and the recovered workflow run. |
| One piece of feedback, or one labeled drill, is traced and regressed. | The root cause lands in one stage, the fix has matching verification, and the record says whether it was a real usage problem. | The original run, the revision commit, and the regression batch. |
| The outward results recompute from the raw batch and trial records. | Sample sizes, windows, denominators, endpoints, and data sources agree, and the conclusions map to implementation. | Eval reports, Actions timings, PR records, and commits. |

### Entry constraints from Segment 4

- Current workflow and caller pins remain at the C7 hosted-acceptance baseline
  (`12597ef` and `9397ac5`), which predates C8's token-accounting fix
  `c447411`. Step 1's two-step A-then-B release pin must advance past C8 and any
  Segment 5 changes.
- Segment 4's independent acceptance set is marked `acceptance-observed`. Any
  Step 3 or post-Segment 4 tuning confirmation requires a new retained
  scenario.
- `evals/prices.json` has no dated prices and settled input merges cache
  tokens. Step 4 cost reporting relies on actual provider or gateway billing
  records.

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
