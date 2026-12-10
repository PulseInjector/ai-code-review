# How ai-code-review runs

ai-code-review is a TypeScript review program with a local CLI and a GitHub Actions workflow. It reads fixed Git revisions, asks a model to find candidate defects, independently verifies those candidates, and records the result with coverage, runtime evidence, durable local history, and a bounded PR summary comment. Hosted PR state lives in one canonical comment so finding identity and decisions survive artifact expiration.

## Follow a local review

The local command starts at `src/cli.ts` and calls `runReview` in `src/review.ts`. The reusable execution core is `src/review-engine.ts`; production reviews and evaluation observations run the same discovery and verification phases through it.

```mermaid
flowchart LR
    person[Engineer] --> cli[Local CLI]
    cli --> review[runReview]
```

`runReview` calls `prepareContext` in `src/context.ts`. That code resolves the requested Git revisions, records the base, head, and merge base, and prepares a fixed snapshot with patches. Excluded or over-limit paths remain visible in the manifest and coverage records.

```mermaid
flowchart LR
    person[Engineer] --> cli[Local CLI]
    cli --> review[runReview]
    review --> context[prepareContext]
    context --> fixed[Fixed commits and review material]
```

If the snapshot contains included changes, `src/discovery.ts` runs discovery and verification through the isolated runtime. `src/orchestration.ts` selects monolithic or specialist discovery, and `src/model-routing.ts` selects the model for each phase. The worker uses read-only repository tools and a phase result tool. The parent validates the worker's result before `src/report.ts` builds the final artifacts.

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

The output directory records the review result and its evidence: the result, report, manifest, coverage, prompts, candidates, verification decisions, sessions, tool trace, timing, usage, and cleanup records. `result.json` distinguishes `complete`, `partial`, `skipped`, and `failed`. A successful process exit alone does not prove that the review was complete. The local CLI also appends an immutable run record to user-local JSONL history through `src/local-store.ts`, so past runs stay queryable after the output directory is deleted.

The fixed snapshot keeps a review tied to the commits named by the caller. This is an inference from revision resolution and material preparation in `src/context.ts`. The verifier also checks that the generated snapshot matches the requested Git SHAs.

## Follow a GitHub review

The PR path uses the same review core. `src/action-entry.ts` is the Action entry point. It resolves the trigger and asks `src/churn-guard.ts` to admit, pause, or ignore the run before any Git fetch or model call. `src/pr-review.ts` captures the PR and creates a handoff package. The workflow runs publication in a separate job.

```mermaid
flowchart LR
    caller[Reusable workflow] --> review[Review job]
    review --> package[Handoff artifact]
```

The review job has read permissions and receives the model key. It uploads the handoff and replay artifacts for the current run and attempt. The publish job has pull request write permission, downloads only that handoff, validates it, and calls `src/publish.ts` to reconcile the canonical comment.

```mermaid
flowchart LR
    caller[Reusable workflow] --> review[Review job]
    review --> package[Handoff artifact]
    package --> publish[Publish job]
    publish --> comment[Canonical PR comment]
    publish --> evidence[Publication evidence]
```

The Action separates model credentials from permission to write comments. The Segment 2 design records this as a trust boundary. It also records why the workflow is the only comment writer: a second writer would break the single-writer guarantee for one repository and pull request. See [the workflow](../.github/workflows/review.yml) and [the Segment 2 design rationale](segment-2-design.md#8-rationale).

## Run fixed evaluations

`bun run eval` reuses the real review engine on frozen Java snapshots; evaluation never runs a parallel model pipeline. `src/eval.ts` freezes the case schedule, configuration, and prices before model work, stores observations and human adjudications in local history, and rebuilds batch reports from those durable records. `src/eval-metrics.ts` recomputes precision, recall, recheck accuracy, latency, and token use without I/O. Truth labels stay outside model material, and the acceptance suite is observed before its labels are read. See [the Segment 4 design](segment-4-design.md).

## Understand the design choices

The current architecture runs locally through the CLI or inside GitHub Actions without a standalone server or database.

- Shared read-only snapshot. `src/context.ts` prepares fixed text snapshots, numbered patches, and frozen base `REVIEW.md` rules once onto disk outside the target checkout. Discovery, specialist sub-reviewers, old-finding rechecks, and independent verification read this shared material without copying full PR diffs into every prompt.
- Independent verification. Candidate discovery never shares its reasoning with verification. Program validation checks exact fixed-snapshot citations before publication.
- Dual-tier persistence without a database server.
  - PR-scoped state. One canonical PR summary comment stores bounded embedded state, so finding IDs, decisions, and checkpoints survive after seven-day Actions artifacts expire. Run artifacts (`handoff`, `replay-export`, `publish-evidence`) carry short-lived transport and diagnostic data only.
  - Local durable history. Local CLI `review` and `eval` runs append immutable JSONL records under a user-local data directory outside any target repository. Review journals have retention and pruning; evaluation journals stay pinned. Developers and maintainers keep permanent history and cross-version comparisons without operating a database.
- Bounded comment state and an I/O-free core. The state reducers in `src/state.ts` perform no GitHub or storage I/O, and `runReview` stays history-free so hosted PR runs never touch local disk. Durable-history writes belong to the CLI layer. Each persisted format keeps one current schema and fails closed on an unsupported version.

## Find the owning code

- `src/cli.ts` parses and dispatches local review, PR review, history, eval, and publish commands.
- `src/review.ts` owns the local review budget, preparation, analysis, and artifact creation.
- `src/review-engine.ts` is the restricted execution core shared by production reviews and eval observations.
- `src/context.ts` owns Git revision resolution, shared read-only snapshot preparation, and coverage omissions.
- `src/scope.ts` owns review fingerprints and incremental-versus-full scope selection.
- `src/budget.ts` and `src/budget-policy.ts` own the shared review and publish deadlines.
- `src/discovery.ts` connects prompts, worker execution, phase results, and validation.
- `src/orchestration.ts` owns the specialist registry, change tiering, and discovery policy selection.
- `src/model-routing.ts` owns per-phase model selection and dated price lookup.
- `src/finding.ts` and `src/rechecks.ts` own due-finding ordering, recheck batching, and current-head recheck validation.
- `src/feedback.ts` owns the fixed PR feedback command grammar and authorized event selection.
- `src/state.ts` owns embedded comment state, generation and finding IDs, lifecycle transitions, duplicate links, and checkpoint eligibility without performing Git or network I/O.
- `src/churn-guard.ts` owns automatic follow-up admission and the unconverged-run counter.
- `src/runtime/worker-process.ts` owns the isolated SDK process, deadline enforcement, and shutdown.
- `src/report.ts` and `src/finding-report.ts` write local run records and shared finding state categories.
- `src/github.ts` owns GitHub REST calls, comment pagination, and effective permission reads.
- `src/action-entry.ts` owns Action inputs, admission, and command dispatch.
- `src/pr-review.ts` captures a PR, runs the review, and writes the handoff and replay export.
- `src/handoff.ts` validates and writes the package passed to publication.
- `src/publish.ts` validates the package and reconciles confirmed report and checkpoint writes on the canonical comment.
- `src/comment.ts` parses and renders canonical PR comment state.
- `src/local-store.ts` owns append-only JSONL history, shard sealing, and pruning.
- `src/eval.ts` owns frozen evaluation schedules, observations, adjudications, and batch reports.
- `src/eval-metrics.ts` recomputes metrics without I/O.
- `src/verification/` drives public CLI journeys and saves deterministic evidence.

Start a change at the boundary that owns its input and invariant. Check [PLAN.md](../PLAN.md) for current segment status. Versioned contracts live in the latest `docs/segment-N-design.md`.

## Debugging map

| Symptom | Owning code | Evidence to inspect |
| --- | --- | --- |
| Missing or invalid model configuration | `src/model-routing.ts`, `src/runtime/worker-process.ts` | Named environment fields, `configuration.json`, `bun run verify doctor --live` |
| Review is partial after tool reads | `src/runtime/context-limits.ts`, `src/review-engine.ts` | `tool-trace.json` pending records and `truncationKind`, `coverage.json` |
| Model retry or phase timeout | `src/runtime/request-policy.ts`, `src/budget-policy.ts` | `requests.json` attempt deadlines and `failureClass`, `timing.json`, `sessions.json` |
| PR run produces no usable report | `src/action-entry.ts`, `src/publish.ts` | Action error annotation, step summary, handoff presence, `publish-result.json` |
| Incremental discovery falls back to a full range | `src/scope.ts`, `src/state.ts` | Report discovery range, fingerprint, checkpoint, and fallback conditions |
| Finding stays open after feedback or a fix | `src/feedback.ts`, `src/rechecks.ts`, `src/state.ts` | Feedback rejections, code assessment, attempted snapshot, tracking revision |
| Local history or automatic output is refused | `src/local-store.ts`, `src/cli.ts` | Root path, permissions, symlink components, `REVIEW_HISTORY_DIRECTORY` |
| Evaluation report has unknown metrics | `src/eval-metrics.ts`, `src/eval.ts` | Frozen batch, terminal states, missing usage, adjudication tips, prices |

Normal bounded `read` pagination records `truncationKind: pagination` with
`pending: false`. Byte-budget, line-length, and search limits remain pending
until the missing work is resolved. A zero-finding partial report therefore
does not establish full coverage.

## Trust boundaries

| Boundary | Enforcing owner | Contract |
| --- | --- | --- |
| Target repository to snapshot | `src/context.ts` | Fixed commit resolution, explicit base `REVIEW.md`, excluded secrets and ambient instructions, no symlink or binary material |
| Model to review result | `src/runtime/review-output.ts`, `src/phase-validation.ts` | Structured submission and exact citations against fixed material |
| Tools to prepared material | `src/runtime/context-limits.ts`, `src/runtime/isolation.ts` | Read-only tools, path confinement, shared byte caps, isolated worker directories |
| Provider to retry policy | `src/runtime/request-policy.ts` | Structured error classes, three attempts, fresh attempt deadlines within immutable session deadlines, no model redirects |
| Review job to publish job | `src/handoff.ts`, `src/publish.ts` | Current strict schemas, fixed product identity, package hashes, run and attempt identity, freshness checks |
| Comment to lifecycle state | `src/comment.ts`, `src/feedback.ts` | Owned canonical state, bounded bytes, exact IDs, actor-bound write or admin permission |
| CLI to private history | `src/local-store.ts` | Private directories and files outside checkouts, no symlink components, redacted append-only frames |

The review job receives the model API key and read permissions. Publication
receives PR write permission without the model key. History I/O belongs to the
CLI and evaluation adapters; the review engine and state reducers do not write
local journals or GitHub comments.
