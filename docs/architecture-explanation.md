# How ai-code-review runs

ai-code-review is a TypeScript review program with a local CLI and a GitHub Actions workflow. It reads fixed Git revisions, asks a model to find candidate defects, independently verifies those candidates, and saves the result with coverage and runtime evidence. The GitHub workflow publishes a bounded summary while keeping detailed run records in artifacts.

## Follow a local review

The local command starts at `src/cli.ts` and calls `runReview` in `src/review.ts`.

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

If the snapshot contains included changes, `src/discovery.ts` runs discovery and verification through the isolated runtime. The worker uses read-only repository tools and a phase result tool. The parent validates the worker's result before it builds the final artifacts in `src/report.ts`.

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
```

The output directory records the review result and its evidence. It includes the result, report, manifest, coverage, prompts, candidates, verification decisions, sessions, tool trace, timing, usage, and cleanup records. `result.json` distinguishes `complete`, `partial`, `skipped`, and `failed`. A successful process exit alone does not prove that the review was complete.

The fixed snapshot keeps a review tied to the commits named by the caller. This is an inference from revision resolution and material preparation in `src/context.ts`. The verifier also checks that the generated snapshot matches the requested Git SHAs.

## Follow a GitHub review

The PR path uses the same dispatcher. `src/pr-review.ts` captures the PR and creates a handoff package. The workflow then runs publication in a separate job.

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

## Understand the design choices

The current architecture runs locally through the CLI or inside GitHub Actions
without a standalone server or database.

- **Shared read-only snapshot.** `src/context.ts` prepares fixed text snapshots,
  numbered patches, and frozen base `REVIEW.md` rules once onto disk outside
  the target checkout. Discovery, old-finding rechecks, independent
  verification, and Segment 4's planned concurrent specialist sub-reviewers read
  this shared material without copying full PR diffs into every prompt.
- **Dual-tier persistence without a database server.**
  - **PR-scoped state.** One canonical PR summary comment stores bounded
    embedded state (`schemaVersion: 2`, implemented on `feat/segment-3` through
    Checkpoints 1 to 4) so finding IDs, decisions, and checkpoints survive after
    seven-day Actions artifacts expire. Run artifacts (`handoff`,
    `replay-export`, `publish-evidence`) carry short-lived transport and
    diagnostic data only.
  - **Local durable history (planned in Segment 4).** Local CLI `review` and
    `eval` runs append immutable JSONL records under a user-local data directory
    outside any target repository (`~/.local/share/ai-code-review/`). Developers
    and maintainers keep permanent local history and cross-version comparisons
    without operating a database.
- **Bounded PR-comment state and an I/O-free core.** Segment 3 completes the
  PR-comment state-machine scope for the first release. Checkpoint 5 adds
  capacity guards, damaged-state recovery, and two-layer live acceptance. Pure
  state reducers (`src/state.ts`) and core review orchestration
  (`src/review.ts`) perform no GitHub or storage I/O, keeping state transitions
  deterministic, testable in memory, and isolated from the comment adapter.

## Find the owning code

- `src/cli.ts` parses and dispatches local review, PR review, and publish commands.
- `src/review.ts` owns the local review budget, preparation, analysis, and artifact creation.
- `src/context.ts` owns Git revision resolution, shared read-only snapshot preparation, and coverage omissions.
- `src/scope.ts` owns review fingerprints and incremental-versus-full scope selection.
- `src/budget.ts` and `src/budget-policy.ts` own the shared 600-second review and 120-second publish deadlines.
- `src/discovery.ts` connects prompts, worker execution, phase results, and validation.
- `src/finding.ts` and `src/rechecks.ts` own due-finding ordering, four-item recheck batching, and current-head recheck validation.
- `src/feedback.ts` owns the fixed PR feedback command grammar and authorized event selection.
- `src/state.ts` owns embedded comment state (`schemaVersion: 2`), generation and finding IDs, lifecycle transitions, duplicate links, and checkpoint eligibility without performing Git or network I/O.
- `src/runtime/worker-process.ts` owns the isolated SDK process, deadline enforcement, and shutdown.
- `src/report.ts` and `src/finding-report.ts` write local run records and shared finding state categories.
- `src/github.ts` owns GitHub REST calls, comment pagination, and effective permission reads.
- `src/pr-review.ts` captures a PR, runs the review, and writes the handoff and replay export.
- `src/handoff.ts` validates and writes the package passed to publication.
- `src/publish.ts` validates the package and reconciles confirmed report and checkpoint writes on the canonical comment.
- `src/comment.ts` parses and renders canonical PR comment state (`schemaVersion: 2`).
- `src/verification/` drives public CLI journeys and saves deterministic evidence.

Start a change at the boundary that owns its input and invariant. For remaining
Segment 3 work (Checkpoint 5), use [the Segment 3 design](segment-3-design.md).
For Segment 4 (local JSONL history, concurrent specialist discovery, and
eval-driven tuning) and Segment 5, see [PLAN.md](../PLAN.md).
