# Project plan

This plan defines the review tool's scope, implementation order, and
acceptance criteria for each feature segment. `CONTRIBUTING.md` covers the
change workflow. `ENVIRONMENT.md` covers the toolchain, commands, and model
configuration.

The "Current state" section records segment progress. Pull requests targeting
`main` record their own status, checks, and review outcomes.

## Current state

Segments 1 through 6 are merged into `main`. Segment 7 is complete on
`feat/segment-7` at `e4fdab1` and is not merged. The segment record below owns
each segment's scope, checkpoint order, acceptance boundary, status, and links.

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

Fixed evaluations score the same engine on frozen Java snapshots and on pinned
external benchmarks. Internal human adjudication and external locator agreement
stay separate evidence classes. Local runs also expose deterministic `--plan`
output and read-only history telemetry.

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
    `publish-evidence`) carry single-run transport and diagnostics only. Never
    use them to recover PR state.
  - **Local durable history.** Local `review` and `eval` runs append structured
    JSONL records under a user-local data directory outside any target
    repository. Review journals are retention-managed. Evaluation journals stay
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
`@opencode/sdk@2.2.7`. The older `@opencode-ai/sdk/v2` entry was replaced in
Segment 1. The source, official documentation in that repository, and npm
metadata support the embedded integration. Third-party examples were excluded
because they mix versions.

## Segment record

Build the segments in order. Later segments reuse the earlier entry points.
Each row states scope, checkpoint order, acceptance boundary, status, and
records. Each changed persisted format has one current schema and one
coordinated version bump. Unsupported versions fail closed. Do not add
converters, parallel decoders, or compatibility shims for earlier development
data. Git history and frozen reports preserve historical reproducibility. The
released baseline is `v1.0.0`.

| # | Segment | Scope and checkpoints | Acceptance boundary | Status and records |
| --- | --- | --- | --- | --- |
| 1 | One real review locally | Fixed commits and a shared read-only snapshot, tool-assisted reading, independent verification, a local report, and a replayable run. Checkpoints: cases and contracts, input and snapshots, controlled runtime, discovery and verification, review command and report. | One cross-file defect, one protected normal change, and one insufficient-material case end to end. | Completed. Live acceptance passed on 2026-11-18. Merged in pull requests #3 and #5. No design document. Contracts live in [ENVIRONMENT.md](ENVIRONMENT.md) and the code. |
| 2 | Reliable feedback on a PR | PR open, update, reopen, and ready triggers, manual reruns, a two-job trust boundary, one validated handoff package, deterministic feedback, and stale handling. | Defect and normal PRs, reruns, failure and partial comments, failed jobs, stale pushes, lost create responses, and corrupt packages. | Completed. Merged in pull request #15 on 2026-11-22. Deterministic GitHub verification passes. Hosted live acceptance remains in Issue #14. [Design](docs/segment-2-design.md). |
| 3 | Incremental review and finding follow-up | Stable finding IDs, confirmed incremental checkpoints, due rechecks, authorized dispositions, capacity limits, and recovery. Checkpoints: state and publication, scope selection, shared budgets and rechecks, feedback and matching, capacity and recovery. | Deterministic checks, seven local live-model runs for the A/B finding lifecycle, and three hosted Actions calls for pinned workflow execution, permission reads, and incremental publication. Both live layers passed on 2026-12-05 against `8cc0997`. | Completed. Merged in pull request #19 on 2026-12-06. [Design](docs/segment-3-design.md) and [accepted candidate](docs/segment-3-design.md#accepted-candidate). |
| 4 | Local JSONL history, orchestration, and eval-driven tuning | Durable review and evaluation history, one-command replay, fixed-case evals, paired controls, specialist discovery, model routing, and acceptance. Checkpoints: C1 history and CLI through C4 shared engine and Control A to C8 token accounting, prompt treatment, three-route comparison, and independent acceptance. | Deterministic checks per checkpoint, live Control A and B batches, hosted C7 acceptance, and the C8 independent batch. C8 rejected the prompt treatment after five known-defect misses and kept the primary route. The acceptance suite passed 36/36 reviews with 12/12 defects found and no displayed alerts on 24 normal or fixed observations. The suite is `acceptance-observed`. Control B and the tiered route did not beat their baselines, so monolithic discovery and the primary model remain the defaults. | Completed. Merged in pull request #21 (`846815e`). [Design](docs/segment-4-design.md), [Control A](docs/segment-4-control-a-results.md), [Control B](docs/segment-4-control-b-results.md), [C7](docs/segment-4-c7-results.md), [C8](docs/segment-4-c8-results.md). |
| 5 | <a id="segment-5-release-and-frictionless-independent-onboarding" name="segment-5-release-and-frictionless-independent-onboarding"></a>Core hardening, onboarding polish, and release | Runtime pagination and request deadlines, PR onboarding and failure visibility, lightweight CLI defaults, and the first pinned release. Checkpoints: C1 runtime reliability, C2 PR interactions and workflow pins, C3 CLI ergonomics, C4 documentation and release verification. | The complete offline suite, formal request policy checks, local live-model smoke, and a hosted PR lifecycle against the pinned release. | Completed. Merged in pull request #22 (`581db91`), tag `v1.0.0` at `5799e2a`. [Design](docs/segment-5-design.md) and [release verification](docs/segment-5-release-results.md). |
| 6 | Review correctness, coverage, runtime reliability, and telemetry | Deterministic findings, explicit exclusion and incompleteness, batched Git I/O, truthful five-category usage, deadline salvage, a shared breaker, zero-model planning, and history telemetry. Checkpoints: C1 finding, coverage, and schema changes. C2 salvage, the breaker, `--plan`, telemetry, and live acceptance. | S6-A1 through S6-A6: stable identity, typed coverage and force-review precedence, bounded batch reads, truthful usage and partial salvage, the single schema cutover, zero-model planning and telemetry, and final verification. All executions passed on 2026-12-12. | Completed. Merged through pull request #23 at `2f57a77`. [Design](docs/segment-6-design.md) and [acceptance record](docs/segment-6-acceptance-results.md). |
| 7 | Evaluation core, follow-up experiments, and external benchmarks | One pure normalized scoring core, four quality axes, a sealed veto-first comparison, blind incremental follow-up, and isolated SWR-Bench and AACR-Bench v2 adapters. Checkpoints: C1 core, schema cutover, and blind follow-ups. C2 external adapters, locator matching, pilots, and segment acceptance. | S7-A1 through S7-A6: old-format rejection, all 34 red-team rows, blind follow-ups with unknown outcomes counted as misses, pinned external imports with leakage removed, small-suite limits, and byte-identical replay. Deterministic checks, authenticated imports, live smoke, the clean-HEAD comparison with independent adjudication (`keep-baseline`), external pilots with retained failed denominators, and 4/4 replays passed on 2026-12-13 against `f224ad6`. | Complete on `feat/segment-7` at `e4fdab1`, not merged into `main`. Live conclusions remain fixed-corpus provisional because no new 20-family blind suite exists. Live positive locator matching remains unobserved under the untouched 12-step worker cap. [Design](docs/segment-7-design.md). |

## Maintaining this plan

Keep source, tests, prompts, fixed fixtures, and truth labels in the
repository. Keep run artifacts outside it. This plan defines scope, order,
dependencies, and acceptance criteria. Each segment design describes its
implementation, and each pull request records its checks, review outcome, and
status. Link to those records rather than duplicating them here.

Once a completed segment has its design document, keep its row in the segment
record as a short summary of scope, checkpoint order, acceptance boundary,
status, and links. Do not duplicate design details. Segment 1 has no separate
design document, so its contracts live in `ENVIRONMENT.md` and the code.

When implementation differs from a row written here, update the row in the same
pull request. When a segment finishes, update its row and the summary in
"Current state", and cite the pull request or, for work not yet merged, the
branch and tested commit.
