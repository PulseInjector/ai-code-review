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

The current PR comment stores a compact summary and the last usable report. Full findings, citations, and traces stay in run artifacts. The Segment 2 design chose this split because comment state must survive after the seven-day artifact retention period. It accepts compact state and a bounded summary to preserve a usable report after later failures.

The comment parser in `src/comment.ts` accepts schema version 1. Segment 3 source implementation has not started. Its proposed format, behavior, module contracts, and acceptance live in [the Segment 3 implementation plan](segment-3-design.md).

## Find the owning code

- `src/cli.ts` parses and dispatches local review, PR review, and publish commands.
- `src/review.ts` owns the local review budget, preparation, analysis, and artifact creation.
- `src/context.ts` owns Git revision resolution, snapshot preparation, and coverage omissions.
- `src/discovery.ts` connects prompts, worker execution, phase results, and validation.
- `src/runtime/worker-process.ts` owns the isolated process, deadline enforcement, and shutdown.
- `src/report.ts` writes the local run records.
- `src/pr-review.ts` captures a PR, runs the review, and writes the handoff and replay export.
- `src/handoff.ts` validates and writes the package passed to publication.
- `src/publish.ts` validates the package and reconciles the canonical comment.
- `src/comment.ts` parses and renders the current compact comment state.
- `src/verification/` drives public CLI journeys and saves deterministic evidence.

Start a change at the boundary that owns its input and invariant. For Segment 3, use the module ownership and contracts in [the implementation plan](segment-3-design.md). That plan defines how comment input, feedback, code assessment, tracking state, and checkpoint publication interact.
