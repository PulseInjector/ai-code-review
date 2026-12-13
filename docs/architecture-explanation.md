# How ai-code-review runs

ai-code-review is a TypeScript review program with a local CLI and a GitHub Actions workflow. It reads fixed Git revisions, asks a model to find candidate defects, verifies those candidates independently, and records the result with coverage, runtime evidence, durable local history, and a bounded PR summary comment. Hosted PR state lives in one canonical comment, so finding identity and decisions survive artifact expiration. The same review engine produces fixed evaluation observations, which a separate pure core scores for quality and efficiency comparisons.

## Follow a local review

The local command starts at [`src/cli.ts`](../src/cli.ts) and calls `runReview` in [`src/review.ts`](../src/review.ts). The shared execution core is [`src/review-engine.ts`](../src/review-engine.ts). Production reviews and evaluation observations run the same discovery and verification phases through it.

```mermaid
flowchart LR
    person[Engineer] --> cli[Local CLI]
    cli --> review[runReview]
    review --> context[prepareContext]
    context --> fixed[Fixed commits and review material]
    fixed --> phases[Discovery and verification]
    phases --> worker[Isolated SDK worker]
    worker --> parent[Validated phase results]
    parent --> output[Run artifacts and report]
    output --> history[Local JSONL history]
```

`runReview` calls `prepareContext` in [`src/context.ts`](../src/context.ts). That code resolves the requested Git revisions, records the base, head, and merge base, and prepares a fixed snapshot with patches. [`src/git-blobs.ts`](../src/git-blobs.ts) reads admitted Git objects in bounded batches and enforces size and deadline limits. [`src/coverage.ts`](../src/coverage.ts) classifies each path as included, excluded, or incomplete, applies force-review rules before noise rules, and derives skip reasons. Excluded and incomplete paths remain visible in the manifest and coverage records.

Two commands report without model work. `--plan` in [`src/planning.ts`](../src/planning.ts) runs the same context analysis and prints one deterministic JSON object with resolved SHAs, path decisions, budgets, model routes, and a nullable skip reason. It needs no model key, creates no output directory, and appends no history. `history telemetry` in [`src/local-store.ts`](../src/local-store.ts) reads frame version 2 records and summarizes terminal states, exclusion and incomplete reasons, usage subtotals, line spans, salvage, and breaker events without changing the history.

If the snapshot contains included changes, [`src/discovery.ts`](../src/discovery.ts) runs discovery and verification through the isolated runtime. [`src/orchestration.ts`](../src/orchestration.ts) selects monolithic or specialist discovery, and [`src/model-routing.ts`](../src/model-routing.ts) selects the model for each phase. The worker uses read-only repository tools and a phase result tool. [`src/runtime/request-policy.ts`](../src/runtime/request-policy.ts) keeps one process-local circuit breaker per route. [`src/runtime/review-output.ts`](../src/runtime/review-output.ts) can salvage an accepted phase output at timeout. The parent validates the worker result before [`src/report.ts`](../src/report.ts) builds the final artifacts.

The output directory records the review result and its evidence: `result.json`, `report.md`, the manifest, coverage, prompts, candidates, verification decisions, sessions, tool trace, timing, usage, and cleanup records. `result.json` distinguishes `complete`, `partial`, `skipped`, and `failed`. A successful process exit alone does not prove that the review was complete. The local CLI appends an immutable run record to user-local JSONL history through [`src/local-store.ts`](../src/local-store.ts), so past runs stay queryable after the output directory is deleted.

The fixed snapshot keeps a review tied to the commits named by the caller. Revision resolution and material preparation in [`src/context.ts`](../src/context.ts) enforce this, and the verifier checks that the generated snapshot matches the requested Git SHAs.

## Follow a GitHub review

The PR path uses the same review core. [`src/action-entry.ts`](../src/action-entry.ts) is the Action entry point. It resolves the trigger and asks [`src/churn-guard.ts`](../src/churn-guard.ts) to admit, pause, or ignore the run before any Git fetch or model call. [`src/pr-review.ts`](../src/pr-review.ts) captures the PR and creates a handoff package. The workflow runs publication in a separate job.

```mermaid
flowchart LR
    caller[Reusable workflow] --> review[Review job]
    review --> package[Handoff artifact]
    package --> publish[Publish job]
    publish --> comment[Canonical PR comment]
    publish --> evidence[Publication evidence]
```

The review job has read permissions and receives the model key. It uploads the handoff and replay artifacts for the current run and attempt. The publish job has pull request write permission, downloads only that handoff, validates it, and calls [`src/publish.ts`](../src/publish.ts) to reconcile the canonical comment. Comment state uses version 4 and canonical padded base64. Findings carry stable IDs and deletion anchors on the merge-base side.

The Action separates model credentials from permission to write comments, and the workflow is the only comment writer. A second writer would break the single-writer guarantee for one repository and pull request. See [the workflow](../.github/workflows/review.yml).

## Run fixed evaluations

`bun run eval` reuses the real review engine on frozen Java snapshots. Evaluation never runs a parallel model pipeline. [`src/eval.ts`](../src/eval.ts) is the controller. It freezes the case schedule, configuration, prices, and registry before model work, stores observations and human adjudications in local history, and rebuilds reports from those durable records.

The scoring core is pure. [`src/eval-metrics.ts`](../src/eval-metrics.ts) accepts only sealed, validated records and computes four quality axes: defect capture, grounded displayed-card validity, clean-PR quietness, and incremental follow-up fidelity. A Claim Ledger accounts for every displayed card. `compareMetrics` applies five stages in order: sealed-input comparability, completion-invariant vetoes, fixed guardrails, superiority or efficiency, and statistical scope. Ratio gates use exact rationals.

Two adapters feed the core. [`src/eval-internal.ts`](../src/eval-internal.ts) normalizes fixed schedules and adjudication records as `human-adjudicated` evidence. [`src/eval-external.ts`](../src/eval-external.ts) imports pinned SWR-Bench and AACR-Bench v2 snapshots, removes leakage fields, and records failed preparation as counted slots. [`src/eval-locator.ts`](../src/eval-locator.ts) matches cards to annotated locations deterministically and reports `automated-locator-proxy` evidence. [`src/eval-follow-up.ts`](../src/eval-follow-up.ts) supplies only the prior finding to a blind recheck session. The two evidence classes are never mixed in one verdict.

Truth labels, external annotations, and acceptance reservations stay outside model material. [`src/eval-acceptance.ts`](../src/eval-acceptance.ts) records first observations before the first model call. [`src/product-identity.ts`](../src/product-identity.ts) hashes product sources separately from the evaluation registry. Small internal suites remain `fixed-corpus` and provisional. Confirmed promotion requires at least 20 independent blind families.

## Understand the design choices

The architecture runs locally through the CLI or inside GitHub Actions without a standalone server or database.

- Shared read-only snapshot. [`src/context.ts`](../src/context.ts) prepares fixed text snapshots, numbered patches, and frozen base `REVIEW.md` rules once onto disk outside the target checkout. [`src/git-blobs.ts`](../src/git-blobs.ts) reads Git objects in bounded batches, and [`src/coverage.ts`](../src/coverage.ts) records each path as included, excluded, or incomplete. Discovery, specialist sub-reviewers, old-finding rechecks, and independent verification read the same material without copying full PR diffs into every prompt.
- Independent verification. Candidate discovery never shares its reasoning with verification. Program validation checks exact fixed-snapshot citations before publication.
- Deterministic preflight. `--plan` uses the same context analysis and model-route validation as a review, but needs no model key, writes no output directory, and appends no history. `history telemetry` reads the current history frame without mutation.
- Dual-tier persistence without a database server.
  - PR-scoped state. One canonical PR summary comment stores bounded embedded state, so finding IDs, decisions, and checkpoints survive after seven-day Actions artifacts expire. Run artifacts (`handoff`, `replay-export`, `publish-evidence`) carry short-lived transport and diagnostic data only.
  - Local durable history. Local CLI `review` and `eval` runs append immutable JSONL records under a user-local data directory outside any target repository. Review journals have retention and pruning. Evaluation journals stay pinned. Developers and maintainers keep permanent history and cross-version comparisons without operating a database.
- Bounded comment state and an I/O-free core. The state reducers in [`src/state.ts`](../src/state.ts) perform no GitHub or storage I/O, and `runReview` stays history-free, so hosted PR runs never touch local disk. Durable-history writes belong to the CLI layer. Each persisted format keeps one current schema and fails closed on an unsupported version.
- One scoring core with two evidence classes. Internal evaluations and external benchmarks share normalization and comparison stages, but human adjudication and locator agreement stay separate. A locator proxy cannot produce a human-confirmed verdict.

## Find the owning code

Local review:

- [`src/cli.ts`](../src/cli.ts) parses and dispatches local review, PR review, history, eval, plan, and publish commands.
- [`src/review.ts`](../src/review.ts) owns the local review budget, preparation, analysis, and artifact creation.
- [`src/review-engine.ts`](../src/review-engine.ts) is the restricted execution core shared by production reviews and evaluation observations.
- [`src/context.ts`](../src/context.ts) owns Git revision resolution, shared read-only snapshot preparation, and coverage omissions.
- [`src/git-blobs.ts`](../src/git-blobs.ts) owns bounded Git object batches, framing, and process cleanup.
- [`src/coverage.ts`](../src/coverage.ts) owns exclusion precedence, force-review rules, incomplete records, and skip derivation.
- [`src/planning.ts`](../src/planning.ts) owns deterministic zero-model plans.
- [`src/scope.ts`](../src/scope.ts) owns review fingerprints and incremental-versus-full scope selection.
- [`src/budget.ts`](../src/budget.ts) and [`src/budget-policy.ts`](../src/budget-policy.ts) own the shared review and publish deadlines.
- [`src/discovery.ts`](../src/discovery.ts) connects prompts, worker execution, phase results, and validation.
- [`src/contracts.ts`](../src/contracts.ts) and [`src/phase-validation.ts`](../src/phase-validation.ts) own candidate structure, fixed-source citations, verification completeness, and deletion anchors.
- [`src/orchestration.ts`](../src/orchestration.ts) owns the specialist registry, change tiering, and discovery policy selection.
- [`src/model-routing.ts`](../src/model-routing.ts) owns per-phase model selection and dated price lookup.
- [`src/finding.ts`](../src/finding.ts) and [`src/rechecks.ts`](../src/rechecks.ts) own due-finding ordering, recheck batching, and current-head recheck validation.
- [`src/feedback.ts`](../src/feedback.ts) owns the fixed PR feedback command grammar and authorized event selection.
- [`src/state.ts`](../src/state.ts) owns embedded comment state, generation and finding IDs, lifecycle transitions, duplicate links, and checkpoint eligibility without Git or network I/O.
- [`src/churn-guard.ts`](../src/churn-guard.ts) owns automatic follow-up admission and the unconverged-run counter.
- [`src/runtime/worker-process.ts`](../src/runtime/worker-process.ts) owns the isolated SDK process, deadline enforcement, and shutdown.
- [`src/runtime/context-limits.ts`](../src/runtime/context-limits.ts) and [`src/runtime/isolation.ts`](../src/runtime/isolation.ts) own read limits, path confinement, and worker isolation.
- [`src/runtime/request-policy.ts`](../src/runtime/request-policy.ts) owns the retry policy and the shared route breaker.
- [`src/runtime/review-output.ts`](../src/runtime/review-output.ts) owns accepted output capture and timeout salvage.
- [`src/runtime/metering.ts`](../src/runtime/metering.ts) owns settled session usage and missing-category evidence.
- [`src/report.ts`](../src/report.ts) writes local run records and reports. [`src/finding-report.ts`](../src/finding-report.ts) renders finding summary lines.
- [`src/usage.ts`](../src/usage.ts) owns five-category token accounting.
- [`src/history-wire.ts`](../src/history-wire.ts) owns the history frame version 2 wire contract and integrity checks.
- [`src/local-store.ts`](../src/local-store.ts) owns append-only JSONL history, shard sealing, pruning, and history telemetry.

GitHub publication:

- [`src/action-entry.ts`](../src/action-entry.ts) owns Action inputs, admission, and command dispatch.
- [`src/github.ts`](../src/github.ts) owns GitHub REST calls, comment pagination, and effective permission reads.
- [`src/pr-review.ts`](../src/pr-review.ts) captures a PR, runs the review, and writes the handoff and replay export.
- [`src/pr-contracts.ts`](../src/pr-contracts.ts) owns the PR result, trigger, outcome, and failure contracts.
- [`src/handoff.ts`](../src/handoff.ts) validates and writes the package passed to publication.
- [`src/publish.ts`](../src/publish.ts) validates the package and reconciles confirmed report and checkpoint writes on the canonical comment.
- [`src/comment.ts`](../src/comment.ts) parses and renders canonical PR comment state.

Evaluation:

- [`src/eval.ts`](../src/eval.ts) owns evaluation schedules, observations, adjudications, batch reports, and adapter selection.
- [`src/eval-contracts.ts`](../src/eval-contracts.ts) owns the current evaluation schemas and normalized types.
- [`src/eval-internal.ts`](../src/eval-internal.ts) owns internal normalization, adjudication DAG resolution, truth binding, and follow-up records.
- [`src/eval-metrics.ts`](../src/eval-metrics.ts) is the pure scoring and comparison core.
- [`src/eval-external.ts`](../src/eval-external.ts) owns external dataset parsing, leakage removal, archive admission, and snapshot reconstruction.
- [`src/eval-locator.ts`](../src/eval-locator.ts) owns deterministic locator matching.
- [`src/eval-follow-up.ts`](../src/eval-follow-up.ts) owns blind follow-up tasks.
- [`src/eval-acceptance.ts`](../src/eval-acceptance.ts) owns acceptance reservations and exposure receipts.
- [`src/eval-external-pins.ts`](../src/eval-external-pins.ts) owns external pins and the fixed mapping policy.
- [`src/product-identity.ts`](../src/product-identity.ts) owns separate product and evaluation registry identities.
- [`src/fixtures/java-eval.ts`](../src/fixtures/java-eval.ts) owns internal Java fixture commits, case truth, and family separation.

Verification:

- [`src/verification/`](../src/verification/) drives public CLI journeys and saves deterministic evidence.
- [`scripts/check-boundaries.ts`](../scripts/check-boundaries.ts) enforces module import boundaries.

Start a change at the boundary that owns its input and invariant, and update that module's tests with the change. [CONTRIBUTING.md](../CONTRIBUTING.md) describes the change workflow from design through review.

## Debugging map

| Symptom | Owning code | Evidence to inspect |
| --- | --- | --- |
| Missing or invalid model configuration | `src/model-routing.ts`, `src/runtime/worker-process.ts` | Named environment fields, `configuration.json`, `bun run verify doctor --live` |
| Review is partial after tool reads | `src/runtime/context-limits.ts`, `src/review-engine.ts` | `tool-trace.json` pending records and `truncationKind`, `coverage.json` |
| Model retry or phase timeout | `src/runtime/request-policy.ts`, `src/budget-policy.ts` | `requests.json` attempt deadlines and `failureClass`, `timing.json`, `sessions.json` |
| Git batch read or cleanup fails | `src/git-blobs.ts`, `src/context.ts`, `src/github.ts` | Git version, framing, object sizes, cleanup result |
| Plan output disagrees with review material | `src/planning.ts`, `src/context.ts`, `src/coverage.ts` | `--plan` JSON, coverage and skip fields, plan tests |
| History telemetry is incomplete or rejected | `src/local-store.ts`, `src/history-wire.ts` | Frame version, incomplete tail, `--since` input, telemetry output |
| PR run produces no usable report | `src/action-entry.ts`, `src/publish.ts` | Action error annotation, step summary, handoff presence, `publish-result.json` |
| Incremental discovery falls back to a full range | `src/scope.ts`, `src/state.ts` | Report discovery range, fingerprint, checkpoint, and fallback conditions |
| Finding stays open after feedback or a fix | `src/feedback.ts`, `src/rechecks.ts`, `src/state.ts` | Feedback rejections, code assessment, attempted snapshot, tracking revision |
| Local history or automatic output is refused | `src/local-store.ts`, `src/cli.ts` | Root path, permissions, symlink components, `REVIEW_HISTORY_DIRECTORY` |
| Evaluation report has unknown metrics | `src/eval-metrics.ts`, `src/eval.ts` | Frozen batch, terminal states, missing usage, adjudication tips, prices |
| External import or locator result is rejected | `src/eval-external.ts`, `src/eval-locator.ts`, `src/eval-external-pins.ts` | Import receipts, mapping coverage, normalized cases, failed slots |
| Comparison reports a provisional or incomplete verdict | `src/eval-metrics.ts`, `src/eval-contracts.ts` | Scope, applicability, Claim Ledger, stage gates, reason codes |

Normal bounded `read` pagination records `truncationKind: pagination` with
`pending: false`. Byte-budget, line-length, and search limits remain pending
until the missing work is resolved. A zero-finding partial report therefore
does not establish full coverage.

## Trust boundaries

| Boundary | Enforcing owner | Contract |
| --- | --- | --- |
| Target repository to snapshot | `src/context.ts`, `src/git-blobs.ts`, `src/coverage.ts` | Fixed commit resolution, explicit base `REVIEW.md`, excluded secrets and ambient instructions, no symlink or binary material, bounded batch reads, typed coverage |
| Planning to caller | `src/planning.ts` | Secret-free model routes, no model key requirement, no output directory, no journal append |
| Model to review result | `src/runtime/review-output.ts`, `src/phase-validation.ts` | Structured submission and exact citations against fixed material |
| Tools to prepared material | `src/runtime/context-limits.ts`, `src/runtime/isolation.ts` | Read-only tools, path confinement, shared byte caps, isolated worker directories |
| Provider to retry policy | `src/runtime/request-policy.ts` | Structured error classes, three attempts, fresh attempt deadlines within immutable session deadlines, no model redirects |
| Review job to publish job | `src/handoff.ts`, `src/publish.ts` | Current strict schemas, fixed product identity, package hashes, run and attempt identity, freshness checks |
| Comment to lifecycle state | `src/comment.ts`, `src/feedback.ts` | Owned canonical state, bounded bytes, exact IDs, actor-bound write or admin permission |
| External dataset to evaluation | `src/eval-external.ts`, `src/eval-external-pins.ts`, `src/eval-locator.ts` | Leakage fields removed before model material, authenticated receipts, deterministic matching, unresolved slots stay counted |
| Evaluation evidence to promotion | `src/eval-metrics.ts`, `src/eval-contracts.ts`, `src/eval-acceptance.ts` | Human and locator evidence never mix, first observation recorded before the first call, scope and thresholds enforced |
| CLI to private history | `src/local-store.ts` | Private directories and files outside checkouts, no symlink components, redacted append-only frames, read-only telemetry |

The review job receives the model API key and read permissions. Publication
receives PR write permission without the model key. History I/O belongs to the
CLI and evaluation adapters. The review engine and state reducers do not write
local journals or GitHub comments.
