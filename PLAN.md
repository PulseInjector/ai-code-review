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

Segment 5 merged into `main` in pull request #22 (`581db91`). The release tag
`v1.0.0` points to `5799e2a`, which that merge includes. Deterministic verification, local live checks, and the pinned hosted
lifecycle passed. See [the Segment 5 design](docs/segment-5-design.md) and
[release verification record](docs/segment-5-release-results.md).

Segment 6 C1 and C2 implementation and all acceptance executions are complete on
`feat/segment-6`. Deterministic checks, separate local live checks, and the pinned
hosted lifecycle passed on 2026-12-12. The branch and evidence await integration
review; Segment 6 is not merged into `main`. See the
[acceptance record](docs/segment-6-acceptance-results.md). Segment 6 owns the
product and history schema cutover. The Segment 7 design remains drafted and
its implementation awaits review of Segment 6 acceptance.
See [the Segment 6 design](docs/segment-6-design.md) and
[the Segment 7 design](docs/segment-7-design.md).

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

The released baseline is `v1.0.0`. Each following segment implements its target
contracts directly and updates internal callers and fixtures together. Each
changed persisted format has one current schema and one coordinated version
bump. Unsupported versions fail closed. Do not add converters, parallel decoders,
or compatibility shims for earlier development data. Git history and frozen
reports preserve historical reproducibility.

Build the segments in order. Each states its goal, steps, and acceptance. Later
segments reuse the earlier entry points.

| Order | Deliverable |
| --- | --- |
| 1. One real review locally | Fixed commits, shared read-only snapshot, tool-assisted reading, discovery and independent verification, a local report, and a replayable run. |
| 2. Reliable feedback on a PR | Automatic and manual triggers, two-job trust boundary, one summary comment, failure and partial feedback, stale handling, and retries. |
| 3. Incremental review and fix follow-up | Stable finding IDs, incremental checkpoints, due open rechecks, separate code and tracking state, capacity limits, and recovery (completes the PR-comment state machine). |
| 4. Local JSONL history, orchestration, and eval-driven tuning | Local append-only JSONL run history, fixed-case evals, paired verification control, concurrent specialist discovery with change tiering, prompt tuning, tiered-model comparison, and loop guardrails. |
| 5. Core hardening, onboarding polish, and release | Core runtime reliability fixes (bounded read pagination and three-level request deadlines), PR onboarding and interaction fixes, lightweight CLI defaults, core-capability documentation, and two-step SHA-pinned release verification. |
| 6. Review correctness, coverage, runtime reliability, and telemetry | Deterministic findings, explicit exclusion and incompleteness, batched Git I/O, truthful usage, deadline salvage, shared circuit breaker, zero-model planning, and local telemetry. |
| 7. Evaluation core, follow-up experiments, and external benchmarks | One normalized scoring core, four quality axes, sealed veto-first comparison, blind rechecks, and isolated SWR-Bench and AACR-Bench v2 adapters. |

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

## Segment 5: core hardening, onboarding polish, and release (completed)

The scope covered runtime pagination and request deadlines, PR onboarding and
failure visibility, lightweight local CLI defaults, and the first pinned release.
Checkpoints ran in order: C1 runtime reliability, C2 PR interactions and workflow
pins, C3 local CLI ergonomics, and C4 documentation and release verification.

The acceptance boundary combined the complete offline suite, formal request
policy checks, local live-model smoke, and a hosted PR lifecycle against the
pinned release. The segment merged into `main` in PR #22 (`581db91`), with tag
`v1.0.0`. Detailed contracts and evidence remain in
[the Segment 5 design](docs/segment-5-design.md) and
[release results](docs/segment-5-release-results.md).

## Segment 6: review correctness, coverage, runtime reliability, and telemetry

[The Segment 6 design](docs/segment-6-design.md) owns the contracts, module
boundaries, invariants, and executable checkpoint evidence. C1 and C2 are
implemented on `feat/segment-6`. All S6-A1 through S6-A6 acceptance executions
passed, including deterministic gates, separate local live checks, and the
SHA-pinned hosted review, fix, and unchanged manual lifecycle. The
[acceptance record](docs/segment-6-acceptance-results.md) fixes the product,
workflow, and caller commits. Integration and evidence review remain pending;
Segment 7 implementation awaits that review.

### Goal

Make findings, coverage, and runtime evidence consistent across local review,
PR publication, and history. Expose deterministic planning without model work
and read-only telemetry over current history.

### Steps

1. C1 delivers asynchronous batch Git reads, pure coverage and identity rules, and deletion anchors. It also executes the single schema cutover (`CommentState` version 4, local history frame version 2 with five-category usage and returned line spans, result transport version 4, and the mechanical five-category sum in `src/eval-metrics.ts`).
2. C2 adds deadline salvage and the shared process-local circuit breaker with updated formal models. It also exposes zero-model `--plan` and read-only `history telemetry`, then completes deterministic and separate live segment acceptance.

### Non-goals

- No evaluation redesign, evaluation schema bump, or new promotion rule.
- No change to the shared 512 KiB read budget, bounded pagination semantics,
  three-level request clocks, or lightweight CLI defaults.
- No SARIF 2.1.0 export or SHA-bound CI display metadata.
- No legacy schema decoder, converter, or compatibility shim.

### Acceptance

| Row | Input or action | Expected result and evidence |
| --- | --- | --- |
| S6-A1 | Duplicate candidates, deletion-only defects, noise rules, and missing material. | Stable identity and raw multiplicity survive. Fixed-snapshot citations validate. Force-review rules override noise. Excluded, incomplete, skipped, and complete states remain distinct. Contract tests and fixed live examples prove the behavior. |
| S6-A2 | Many blobs, oversized objects, fragmented pipes, and older Git framing. | Async batch reads enforce size and deadline limits with bounded cleanup. Snapshot and GitHub journeys pass. A hosted run records its Git version and cleanup result. |
| S6-A3 | Missing usage fields, clipped pages, accepted output at timeout, and concurrent transient failures. | Five-category usage stays truthful. Line spans describe returned output. Salvage remains partial. The breaker shares route state and does not trip on 429. Runtime tests and formal models prove these invariants. Live smoke remains separate evidence. |
| S6-A4 | Comment version 4, frame version 2, and old-format inputs. | Canonical standard base64 and current storage contracts round-trip. Old versions fail closed. Product transport changes once with embedded contracts. The full test suite, including mechanically updated eval consumers, passes. |
| S6-A5 | Local and PR `--plan`, then `history telemetry`. | Planning needs no model key or output directory. It appends no history. Telemetry reads version 2 records without mutation. CLI tests and a local live-record inspection prove the result. |
| S6-A6 | Final segment verification. | Doctor, typecheck, full tests, verification journeys, and request-policy model checks pass. Local live smoke and a hosted review lifecycle have separate evidence records. |

### Entry constraints

- The baseline is `main` at `581db91`, PR #22, tag `v1.0.0`.
- Comment state changes from version 3 to 4. Local history frames change from
  version 1 to 2. The design records affected product transport versions.
- The single cutover includes the final coverage, usage, line-span, salvage,
  and breaker fields. No later checkpoint adds a second schema version.
- `src/eval-metrics.ts` receives only the mechanical five-category usage sum
  needed to keep its current tests and callers valid. Segment 7 owns replacement.
- The force-review allowlist includes migrations, SQL, workflows, infrastructure,
  ownership, dependency manifests, and `.gitattributes`. Attribute authority
  comes only from the base commit.

## Segment 7: evaluation core, follow-up experiments, and external benchmarks

[The Segment 7 design](docs/segment-7-design.md) owns metric definitions,
comparison stages, schemas, adapters, and the 34-case red-team matrix. C1 is
implemented on `feat/segment-7`; the corrective pass finalizes isolated blind
rechecks, atomic comparison exposure, external-ready contracts, normalized
case storage, canonical exports, and the statistical and comparator proofs.
Checkpoint verification is recorded in the design. C1 corrective verification passed 840 tests and all six requested CLI, Java,
SDK, runtime, and orchestration checks. C2 now implements both isolated
external adapters and the deterministic locator matcher. Its live internal
follow-up pilot completed; the SWR-Bench and AACR-Bench pilot slots reached the
registered worker step limit without a submitted review result. Those failures
remain visible in the pilot denominators. See the C2 checkpoint record for the
evidence boundary and individual outcomes.

### Goal

Produce auditable quality and efficiency decisions from one pure normalized
core. Measure defect capture, displayed-card validity, clean-PR quietness, and
blind incremental follow-up without mixing human and locator evidence.

### Steps

1. C1 separates product and evaluation provenance, replaces the scoring and comparison engine with the normalized pure core and all 34 red-team proof cases, and executes the single internal evaluation schema cutover. It also populates real blind follow-up recheck observations.
2. C2 adds isolated SWR-Bench and AACR-Bench v2 snapshot adapters with `externalSnapshotSchema` version 1 and deterministic locator matching. It also runs preregistered pilots and completes deterministic and separate live segment acceptance.

### Non-goals

- No mixed promotion verdict across `human-adjudicated` and `automated-locator-proxy` evidence.
- No direct comparison of locator scores with external LLM-judge leaderboards.
- No confirmed generalization claim from the existing four-family acceptance suite.
- No new product-history schema, runtime policy redesign, SARIF export, or CI display metadata.
- No automatic default change merely because an experiment finishes.

### Acceptance

| Row | Input or action | Expected result and evidence |
| --- | --- | --- |
| S7-A1 | Current eval inputs through either adapter, plus old schema versions. | One validated normalized core scores current records. All old formats fail closed. Schema and boundary tests pass. |
| S7-A2 | The 34-case red-team matrix and sealed comparisons. | The Claim Ledger conserves cards. Four axes retain typed applicability. Veto-first comparison uses exact thresholds and repeat-invariant roots. All matrix cases pass before live claims. |
| S7-A3 | Persisting and addressed follow-up snapshots. | Real blind rechecks populate observations. Unknown outcomes remain denominator misses. Scripted proof and independently adjudicated live sessions remain separate. |
| S7-A4 | Pinned SWR-Bench and AACR-Bench v2 imports. | Leakage fields and untrusted Git metadata cannot enter model material. One-to-one locator matching is deterministic. Missing slots remain counted. Fixture tests and separate live pilots report proxy metrics. |
| S7-A5 | Small dev suites, new blind acceptance, incomplete metering, and efficiency treatments. | Small or observed suites remain provisional. Confirmed promotion requires at least 20 independent blind families and the registered inference checks. Missing prices block cost claims only. Deterministic gates and explicitly scoped live evidence prove the distinction. |
| S7-A6 | Final segment verification and report replay. | Doctor, typecheck, full tests, and verification journeys pass. Canonical replay is identical. Live smoke, internal follow-up batches, and both external pilots retain failed slots and state their evidence class. |

### Entry constraints

- Segment 6 supplies comment state version 4 and local history frame version 2,
  with five-category usage and separate excluded and incomplete paths.
- The starting eval catalog has four dev and four acceptance families.
  Segment 4 acceptance truth remains observed. A new schema number does not
  restore unseen status.
- Config, batch, observation, metric report, comparison report, prices, catalog,
  truth, and external snapshot contracts change only as listed in the design.
  No parallel decoder or converter is permitted.
- Statistical-scope correctness does not require a product improvement.
  Without a qualifying new blind suite, live conclusions stop at provisional.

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
