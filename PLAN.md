# Project plan

This plan defines the review tool's scope, implementation order, and
acceptance criteria for each feature segment. `CONTRIBUTING.md` covers the
change workflow. `ENVIRONMENT.md` covers the toolchain, commands, and model
configuration.

The "Current state" section records segment progress. Pull requests targeting
`main` record their own status, checks, and review outcomes.

## Current state

Segment 1, one complete local review, is merged. Pull request #3 added the
review command and the reports. Pull request #5 added the verification CLI and
the project skill.

Segment 1 acceptance passed on 2026-11-18. The defect case published one
verified finding. The guarded case published none. The incomplete-material
case reported partial coverage. `bun run smoke:review` reruns the three live
cases.

Segment 2, GitHub PR feedback, merged through pull request #15 on 2026-11-22.
Its implementation design is
[docs/segment-2-design.md](docs/segment-2-design.md). The deterministic GitHub
verification passes. Later live runs used fixed product versions and reached
the provider, but published only failure notes. Issue #14 tracks the remaining
live acceptance. Neither the merged implementation nor a published failure
note proves that a live review succeeded.

Segment 3, incremental review and finding follow-up, merged through pull
request #19 on 2026-12-06. It includes comment state `schemaVersion: 2`,
confirmed checkpoints, incremental scope fingerprints, the shared 600-second
budget, due-finding rechecks, authorized feedback, capacity limits, damaged-state
recovery, and the Java lifecycle fixture. Deterministic verification and both
live acceptance layers passed on 2026-12-05 against candidate `8cc0997`. The
[acceptance record](docs/segment-3-design.md#accepted-candidate) fixes the tested
Action and workflow references.

Segment 4 is in progress on `feat/segment-4`. C1 adds private local JSONL
history and pruning, C2 adds eight Java families and 24 fixed review snapshots,
and C3 adds frozen evaluation batches, DAG adjudication, and durable metrics.
C4 implements the shared engine and eval-only Control A. C1 through C4 are
implemented and verified. The [Segment 4 design](docs/segment-4-design.md) and
[Control A results](docs/segment-4-control-a-results.md) record the checks and
live development experiments. C5 adds explicit phase model routing, fingerprint
v2, and handoff manifest v3; its deterministic and live checks passed. C6
implements concurrent specialist
discovery and Control B. C5 and C6 are implemented and verified. The
[Control B results](docs/segment-4-control-b-results.md) retain 180 live
development reviews and 128 maintainer adjudications. Incomplete execution and
usage make promotion inconclusive; monolithic remains the default. C7 implements Mode 1 triggers, authorized active comments, and CommentState v3
churn admission. C7 deterministic and hosted acceptance pass. The
[C7 acceptance record](docs/segment-4-c7-results.md) retains six real workflow
runs, zero-write pauses, manual bypass, and convergence reset. C8 is complete:
the token-accounting fix passed, the prompt treatment was rejected and reverted,
inconclusive model comparisons retained primary, and the 36-observation
independent acceptance passed. See the [C8 results](docs/segment-4-c8-results.md)
for the adjudications, limitations, and reconstruction evidence. Control A
retains the exact `segment-3-budget-v1` discovery deadline and supports no
unsplit Arm A.

## Goal and scope

Ship a CI-native, zero-backend AI code review product that developers can run
locally from the CLI or add directly to a GitHub repository. A developer pushes
changes and receives a quiet, high-signal report of functional defects backed
by fixed-snapshot code evidence. After a fix or an optional written disposition,
the next review follows up on the same numbered issue. Locally, every review and
evaluation run appends durable JSONL history so a developer or maintainer can
inspect past runs, replay fixed cases, compare architectures and models, and
publish evidence-backed improvements.

The delivery includes the review program, an Action with a reusable workflow,
the local append-only JSONL history store, the prompts and orchestration logic,
fixed cases with an eval program, the onboarding docs, and a record of one
independent user who completes setup and a fix followed by a recheck.

### Foundational architecture

The product runs locally through the CLI or inside GitHub Actions with local
append-only JSONL history. It uses no standalone backend or database server:

- **Shared read-only snapshot material.** Each run freezes `base`, `head`, and
  `mergeBase` commits. It exports text snapshots, numbered per-file diffs, and
  explicit base `REVIEW.md` rules once onto disk outside the target repository.
  Discovery, concurrent specialist sub-reviewers, and independent verification
  read this shared material without copying full PR diffs into every prompt.
- **Independent verification and quiet reporting.** Candidate discovery never
  shares its reasoning chain with verification. Program validation checks exact
  fixed-snapshot citations before publication, keeping feedback focused on
  verified functional defects.
- **Dual-tier persistence without a database server.**
  - **PR-scoped state on GitHub.** One canonical PR summary comment stores
    bounded, strictly versioned embedded state (evolved directly while the
    product remains unreleased; `schemaVersion: 3` in Segment 4) that survives
    after 7-day GitHub Actions artifacts expire. Actions artifacts (`handoff`,
    `replay-export`, `publish-evidence`) carry single-run transport and
    diagnostic data only. Never use them to recover PR state.
  - **Local durable history on developer and maintainer machines.** Local
    `review` and `eval` runs append structured JSONL records under a user-local
    data directory outside any target repository (`$XDG_DATA_HOME/ai-code-review/`
    or `~/.local/share/ai-code-review/`), physically split into
    retention-managed `journals/review/` and pinned `journals/eval/<batchId>/`.
    Runs and evaluation batches remain queryable and comparable on disk without
    SQLite or a database server.
- **Bounded PR-comment state and an I/O-free core.** Segment 3 completes the
  core finding-tracking state machine; while unreleased, Segment 4 evolves the
  existing `CommentState` schema directly (`schemaVersion: 3`) where needed
  rather than adding legacy shims or indirect workarounds. Domain state reducers
  (`src/state.ts`) and review orchestration (`src/review.ts`) perform no GitHub
  or storage I/O. That boundary keeps state transitions deterministic, testable
  in memory, and isolated from the comment publication adapter.

The scope is fixed to collaborator branches in one repository and to ordinary
functional correctness. A self-built Java repository provides acceptance.
TypeScript orchestrates the product. OpenCode v2.2.7 runs the model and the
tool loop. GitHub Actions runs the hosted workflow.

The first release assists human review. It is not a merge gate. Automatic
fixes, generated tests, production deployment monitoring, fork PRs,
multi-model voting, cross-repository indexing, and a standalone backend are
out of scope for the first release. The eval program runs self-built cases. When reviewing a
user PR, the product only reads code and existing tests.

## Verified technical baseline

The technical baseline comes from direct inspection of the local `opencode`
checkout on 2026-11-13 at tag v2.2.7, commit
`fedc6f208aa2bd54c1019227214568083f6380ad`. The source, official documentation
in that repository, and npm version metadata support the embedded integration
below. Third-party examples were excluded because they mix OpenCode versions.

The product uses `@opencode/sdk@2.2.7`. The older `@opencode-ai/sdk/v2` entry
from early drafts was replaced in segment 1. Source citations in this plan, such
as `packages/core/src/config/discovery.ts:26`, are package paths relative to
that v2.2.7 checkout.

## Segment overview

The product is unreleased. Implement the target contracts directly and update
internal callers and test fixtures together. Do not add converters, parallel
execution paths, or fields solely to support data from earlier development
segments. Retain schema versions and strict input validation. If a stored
version is unsupported, report a clear error and leave the comment unchanged.
With authorization, remove obsolete development comments from test fixtures
before acceptance. If a later format change affects released data, determine
the migration requirements from users' data retention needs.

Build the segments in order. Each segment states its goal, its steps, and its
acceptance. Later segments reuse the earlier entry points.

| Order | Deliverable |
| --- | --- |
| 1. One real review locally | Fixed commits, shared read-only snapshot, tool-assisted reading, discovery and independent verification, a local report, and a replayable run. |
| 2. Reliable feedback on a PR | Automatic and manual triggers, two-job trust boundary, one summary comment, failure and partial feedback, stale handling, and retries. |
| 3. Incremental review and fix follow-up | Stable finding IDs, incremental checkpoints, due open rechecks, separate code and tracking state, capacity limits, and recovery (completes the PR-comment state machine). |
| 4. Local JSONL history, orchestration, and eval-driven tuning | Local append-only JSONL run history, fixed-case evals, paired verification control, concurrent specialist discovery with change tiering, prompt tuning, tiered-model comparison, and loop guardrails. |
| 5. Release and frictionless independent onboarding | A versioned release, zero-command default onboarding UX, one independent user trial, measured results, and the documented storage boundary. |

## Segment 1: one real review locally

### Goal

A developer supplies a local Git repository and a base and head commit, then
receives a review report with trigger conditions, consequences, and code
locations, plus the scope that was not reviewed. At least one cross-file
defect, one protected normal change, and one insufficient-material case must
run end to end. This segment is local only. The later PR integration reuses
the same review entry.

### Steps

1. **Start from the entry point and executable cases.** Create the repository
   with Bun 1.4.4 and TypeScript. Pin `@opencode/sdk` and `@opencode/plugin`
   to 2.2.7 and commit the lockfile. Create `src/cli.ts`, `src/contracts.ts`,
   `src/context.ts`, `src/review.ts`, `src/runtime/opencode-v227.ts`,
   `src/runtime/worker.ts`, `src/runtime/context-limits.ts`, and
   `src/report.ts`, and point the `review` script at the CLI.
   `contracts.ts` defines the data types and one boundary validation layer.
   Parse the input into internal types once, and do not revalidate it in every
   layer.

   Build the case repository in `fixtures/java-review/`. A service method
   changes an empty-result branch from returning an empty collection to
   returning `null`, while an unchanged caller still iterates the result. A
   Java assertion program proves that the base passes, the defect head fails,
   and the fix passes. A guarded branch with a null-checked caller is a normal
   change. Record the commit SHAs, the business rule, and the test outputs.
   Truth labels live in `evals/labels/` and never enter the model material.

2. **Define the minimum data that flows through, then prepare the snapshot.**
   `Snapshot` holds `baseSha`, `headSha`, and `mergeBaseSha`. Add the repository
   ID, the PR number, and the run ID and attempt after the GitHub integration.
   `Candidate` holds a candidate ID, the change location, a trigger, a
   consequence, a root-cause claim, and code citations. `Verification` returns
   `keep`, `reject`, or `unknown` for each candidate, with a reason and
   evidence. `ReviewResult` holds the snapshot, one of
   `complete`, `partial`, `failed`, or `skipped`, the verified issues,
   coverage, stage errors, usage, and versions. A citation carries the snapshot
   side, a relative path, start and end lines, and a short excerpt. A Markdown
   link alone is not a citation.

   `context.ts` resolves both revisions to commit SHAs, computes the merge
   base, and uses Git file lists and per-file diffs to prepare the material.
   The discovery range is `mergeBase → head`, and the current base branch SHA
   is recorded separately. The material is built from Git objects into
   `material/merge-base/`, `material/head/`, and `material/patches/`. The
   user's worktree is never the run directory. Keep rename and deletion
   information. Copy plain text files only, and exclude binaries, symlinks,
   secret-like files, and runtime configuration directories. The target
   repository's `.opencode`, `.agents`, and `.claude` directories and its
   `AGENTS.md` never sit in an auto-discoverable location. Review instructions
   are read from the fixed base and passed in as explicitly sourced material.

   The initial limits live in `review.config.json`: at most 50 changed text
   files, 256 KiB of patches, and 8 MiB of searchable snapshot text. Include
   files in a fixed order: changed files first, then same-directory source
   files, then other paths, sorted. The full file list is always kept. When a
   limit trips, write the included and omitted lists and mark the run
   `partial`. Never call silent truncation a complete input. Normalize real
   paths and keep no symlinks.

3. **Embed the v2.2.7 SDK in a child process.** `cli.ts` calls `review.ts`,
   which starts the clock and then starts `worker.ts`. The child process owns
   the SDK host for one run and creates the discovery session and then the
   verification session. The parent process owns the total deadline and the
   result files, so an explicit terminal state exists even after the child
   exits. After the first install, run a no-model import, create, and close
   check before any model work. That check is the first integration
   acceptance.

   `opencode-v227.ts` uses the public Promise SDK entry with one argument:

   ```ts
   import { OpenCode } from "@opencode/sdk"

   const host = await OpenCode.create({
     config: {
       directory: runConfigDir,
       project: false,
       claude: false,
       content: JSON.stringify(reviewConfig),
     },
     fs: { filewatcher: false },
     plugins: [contextLimitsPlugin],
   })
   ```

   The variables come from the implementation, and `contextLimitsPlugin`
   follows step 5. Before startup, give the child its own HOME, XDG, and
   config directories for this run. Assemble the PATH, the needed system
   environment, and the model key explicitly. Never inherit the host's
   `OPENCODE_*` values, existing authentication, or connection configuration.
   The first version supports macOS local development and Linux CI. The
   preflight reads these system config sources: `/etc/opencode` on Linux, and
   on macOS `/Library/Application Support/opencode`,
   `/Library/Managed Preferences/<user>/ai.opencode.managed.plist`, and
   `/Library/Managed Preferences/ai.opencode.managed.plist`. If a loadable
   system config exists, fail with "a clean environment is required" and exit.
   Never delete the host configuration.

   `reviewConfig` uses the V2 `permissions` rule array: first
   `action:"*", resource:"*", effect:"deny"`, then allow `read`, `grep`, and
   `glob`. Pass the same set at session creation. Set `agents.build.steps` to
   12, `plugins` to `["-opencode.config.instruction"]`, `snapshots` to `false`,
   and `share` to `"disabled"`. Keep the built-in plugin that provides the
   three code tools. Do not use `plugins: ["-*"]`. For permission rules the
   later match wins, so reads outside the directory stay denied.

   Isolation comes from the clean environment, the disabled project config,
   and the read-only snapshot together. `config.directory` does not disable
   system config by itself, and the public `OpenCode.create` takes no second
   `overrides` argument. The built-in `read` tool can still discover a nearby
   `AGENTS.md`, so the material directory excludes auto-loadable instructions
   and the needed rules are passed in explicitly. Sources:
   `packages/sdk/src/opencode.ts:10`,
   `packages/core/src/config/discovery.ts:26`,
   `packages/core/src/tool/plugin/read.ts:129`.

4. **Complete one session lifecycle, then reuse it for both phases.** The
   default connection is an OpenAI-compatible provider. The parent maps
   `REVIEW_MODEL_API_KEY` from the caller to `OPENAI_API_KEY` in the worker,
   and the worker checks that it is nonempty. Add
   `providers: { openai: { settings: { apiKey: "{env:OPENAI_API_KEY}" } } }`
   to `reviewConfig`. The substitution happens in memory at runtime, and the
   parsed configuration is never printed.

   The model ID is named explicitly. Check it against the list from
   `host.model.list({ location: { directory: materialRoot }, types: ["chat"] })`:
   the entry must have the expected provider ID, the exact model ID, and
   enabled status. Never guess a model or silently take the first one. The
   list only proves the model is enabled in the runtime directory. The first
   model call proves real API access. An authentication or model error fails
   the run outright.

   Create each session with
   `host.sessions.create({ location: { directory: materialRoot }, model: { providerID, id: modelID }, permissions })`.
   Create discovery and verification separately. Never fork one from the
   other, because a fork inherits reasoning.

   Subscribe to `host.events.subscribe(...)` and wait for the connection
   before calling `host.sessions.prompt({ sessionID, text })`. The
   subscription is lazy, so holding the iterator does not mean listening.
   Read `event.data` and watch `session.status`. Events only wake the reader
   and show progress. The prompt call returns acceptance, not the result.

   Page through `host.message.list({ sessionID, order: "asc", cursor })` to
   find the `type: "idle"` message after this input, and check that `outcome`
   is `succeeded`, `failed`, or `interrupted`. Poll once per second as a
   backstop for missed events. The idle state at session creation never counts
   as success. On success, select the validated result-tool submission within
   that prompt-to-idle interval. Check for assistant and idle errors, then
   read cumulative usage from `host.sessions.get({ sessionID })`. Use per-step
   messages for phase analysis and cumulative fields for totals. Never add the
   two together. In `finally`, cancel the event subscription and
   `await host.close()`. Sources:
   `packages/client/src/promise/generated/types.ts:3328` and `:3920`,
   `packages/client/src/promise/generated/client.ts:1749`,
   `packages/schema/src/session-message.ts:291`, and the same-version official
   SDK docs at `services/site/src/docs/content/build/sdk/index.mdx`.

5. **Write the first prompts so that tool reading follows evidence.**
   `prompts/discover.md` receives the change description, the file list, the
   diffs, the snapshot paths, and the review conventions. The task is to find
   functional defects introduced or exposed by this change, with a possible
   trigger, a consequence, and code citations. The model uses `glob` to find
   files, `grep` to find symbols and calls, and `read` to confirm the
   implementation. The program never hardcodes a call order.
   `prompts/verify.md` receives the same snapshot and the structured
   candidate claims only. It checks caller protections, complete branches,
   existing behavior, and counter-evidence for each candidate. It never
   receives the discovery session's reasoning.

   Review phases submit results through schema-declared plugin tools. Discovery
   uses `review_submit_discovery` and verification uses
   `review_submit_verification`. The fixed v2.2.7 prompt API has no
   `json_schema` parameter. Tool schemas derive from the existing domain
   schemas, and the program checks exact source evidence before accepting a
   submission. The OpenAI-compatible request hook requires tool use until
   acceptance and disables further calls afterward. It preserves the SDK
   step cap and runs before request-policy accounting. The model can correct
   rejected tool arguments within the same SDK loop and original budgets. No outer repair prompt or JSON repair is
   allowed. Final assistant prose never supplies review results. A refusal,
   incomplete turn, or absence of a valid submission remains a failure.
   At most 8 candidates enter, and at most 5 new issues publish. The excess
   and any candidate left unverified by the budget go into coverage.
   Insufficient material yields `unknown`, which never publishes.

   `context-limits.ts` registers a product plugin with
   `Plugin.define({ id: "review.context-limits", setup })` and passes it as
   an SDK `plugins` argument. An `execute.before` hook on `read`, `grep`, and
   `glob` clamps `event.input.limit` to 1 through 100 and sets it to 100 when
   absent. It keeps `read`'s offset so the next call can continue. An
   `execute.after` hook caps each text return at 32 KiB and the whole run at
   512 KiB of reads, counted in UTF-8 bytes, trimmed on whole lines with room
   left for the truncation note. The cumulative budget is decremented in a
   synchronous callback on shared worker state, so parallel tool calls cannot
   overshoot. The hook replaces `event.result.content`, clears the old
   `output`, sets `metadata.truncated: true`, appends a truncation note naming
   the unreturned range, and writes to the parent-visible coverage record.
   When the budget is exhausted, the before hook throws an explicit
   tool-budget error and tells the orchestrator to stop.

   A limit applying is not the same as a truncation. Record uncovered only
   when the native tool reported a truncation, the hook actually clipped, or
   the cumulative budget was reached. Offset continuation stays allowed, and
   the report names the requests never completed. Truncated model JSON output
   is still an invalid result. The plugin setup returns a cleanup function
   that disposes both hook registrations, and the SDK close releases its
   scope. The built-in tools still do the actual reads and searches, so the
   product writes no tool loop of its own. `tool_output` is not a uniform
   hard cap for built-in tools with truncation metadata, which is why the
   explicit hooks exist. Sources: `packages/plugin/src/promise/tool.ts:38`,
   `packages/core/src/tool.ts:175`,
   `packages/core/src/tool-output.ts:69`.

6. **The program checks the results and writes the report.** `review.ts` runs
   prepare, discover, validate candidates, verify, and assemble. It checks
   that candidate IDs cover everything, that citations point at the fixed
   snapshot with existing lines, that excerpts match exactly, and that field
   lengths and states are legal. Group duplicate candidates by file, symbol,
   and root cause, and never force an uncertain merge. `report.ts` writes
   JSON and Markdown: the commits, the issues with evidence, the uncovered
   scope, the run result, the duration, and the usage. Issues excluded by the
   five-issue cap are recorded, never counted as nonexistent.

   The whole run has one 300-second budget covering preparation, worker
   initialization, both sessions, and cleanup. External Git commands share
   the remaining deadline and the parent can stop them. The tool step count
   and the model request count are different measures. `agents.build.steps`
   caps the tool loop, and one final summary request may still follow. Ten
   seconds before the total deadline the parent requests a worker interrupt.
   The cleanup grace fits inside 300 seconds. If the absolute deadline
   passes, the parent kills the process group, and unsettled usage is marked
   unknown. Segment 2 retains this baseline. Segment 3 reuses deadline
   enforcement with [the budget policy in its design](docs/segment-3-design.md#budget-policy).
   Source: `packages/core/src/session/runner/llm.ts:256`.

7. **Keep replay records in the run artifacts.** Each run writes
   `manifest.json`, the snapshots and input list, the candidates, the
   verifications, the tool trace, the final result, the phase timings, and
   the versions to `runs/<runId>/`. The prompt bodies live in versioned files
   and the artifacts record their hashes. Secrets never enter a file. Keep
   actual failures and the runs before and after a fix, for tuning and for
   diagnosing hard cases.

   The command contract is
   `bun run review -- --repo <fixture-path> --base <SHA> --head <SHA> --out <run-dir>`.
   `cli.ts` parses the arguments, and Git operations run through argument
   arrays, never through concatenated shell text.

### Acceptance

| Input or action | Expected result | Evidence |
| --- | --- | --- |
| Install the pinned dependencies, create and close the SDK, then run the defect base and head. | The SDK exits. The cross-file defect reaches the report through discovery and verification, and its citations jump to real code at fixed commits. | Lockfile, exit codes, candidate and verification JSON, tool trace, report. |
| Run the normal variant with a protected caller. | The report has no defect for it. If discovery raised it, verification gives the exclusion reason. | Base and head code, the matching candidate, the verification reason. |
| Delete a key caller file, or lower the material limits. | The report says insufficient material or partial. A zero-issue report never stands in for a complete pass. | `manifest.json`, coverage, final report. |
| Make a test adapter return invalid JSON, a missing candidate ID, or an out-of-range citation. | The application rejects the invalid result, the error names the stage, and no fabricated location is published. | Orchestration behavior tests, failure results. |
| Use a fixture with a sentinel plugin, an `AGENTS.md`, and an out-of-directory reference, then trigger a timeout. | The target repository's plugin stays inactive, `AGENTS.md` enters only as explicit material, the out-of-directory read is denied, the over-limit tool returns an explicit marker, and the child exits by the total deadline. | SDK integration tests, plugin marker checks, exit and usage records. |

Model output is not identical every run. When a defect or a normal case
misses its expected outcome, locate the fault in the input, the discovery, or
the verification, fix it, and rerun the acceptance. Keep the failed records.
Deterministic tests check the engineering contract, and live calls check the
model capability.

### Stage-one development checkpoints

The feature segment above remains the source for product behavior. Segment 1
uses `feat/local-review`, created from `main`, as its integration branch.
Complete the checkpoints in order on that branch, using local task branches
when they help. Verify each checkpoint before starting the next. No
checkpoint requires an Issue or a pull request.

| Checkpoint | Scope | Depends on | Acceptance evidence |
| --- | --- | --- | --- |
| 1. Cases and contracts | Create the Java Git cases, the review data contracts, boundary validation, and the deterministic test entry point. Keep truth labels separate from model input. | None | Java assertions show the base passes, the defect commit fails, the fix passes, and the guarded variant passes. The model material contains no labels. |
| 2. Input and snapshots | Parse CLI inputs. Resolve fixed commits and the merge base. Build file manifests, diffs, and searchable snapshots. Enforce exclusions and size limits. | Checkpoint 1 | Temporary-repository tests cover fixed-SHA behavior, rename, deletion, binary and symlink exclusion, and a partial manifest when limits are exceeded. |
| 3. Controlled model runtime | Add the isolated SDK worker, the model configuration, session completion, read limits, timeout, interruption, and cleanup. | Checkpoint 1 | SDK lifecycle and isolation checks pass. A configured live model call completes. Failure and timeout produce explicit results and release resources. |
| 4. Discovery and verification | Use the snapshot through separate discovery and verification sessions. Validate candidates, citations, and keep, reject, and unknown decisions before publication. | Checkpoints 2 and 3 | Deterministic tests reject malformed JSON, missing candidate IDs, and invalid citations. A guarded caller cannot become a confirmed defect. |
| 5. Review command and report | Connect the full command and produce JSON, Markdown, coverage information, and replayable run artifacts. | Checkpoint 4 | Run the real command on the defect, guarded, and insufficient-material cases. Inspect the report, the code evidence, the coverage, and the process exit. |

For checkpoint 3, the repository configuration in `ENVIRONMENT.md` is
authoritative: `REVIEW_MODEL_PROVIDER_ID`, `REVIEW_MODEL_BASE_URL`,
`REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY`. The smoke check uses an
OpenAI-compatible endpoint. This wording supersedes any older provider text,
and the implementation must not silently narrow the supported configuration.

Run the full stage-one acceptance on `feat/local-review` after all five
checkpoints. Stage one finishes only when the real model run produces a report
with verifiable code evidence for the cross-file defect, does not publish the
guarded variant as a confirmed issue, exposes incomplete coverage or a
failure, and closes its worker within the run budget. Only after that
acceptance passes, open one pull request from the integration branch to
`main`. Missing model credentials leave the live acceptance criteria open.

## Segment 2: reliable feedback on a PR

The implementation design is
[docs/segment-2-design.md](docs/segment-2-design.md). Its checkpoint sequence
governs implementation order. This section remains the authority for scope
and acceptance.

### Goal

A PR that is opened, updated, reopened, or marked ready gets reviewed
automatically, and a maintainer can rerun a review manually. The author sees
progress in Actions and the final feedback in one PR summary comment. A
failure, a partial completion, and a stale result are each distinguishable.
Every run still reviews the full PR. Cross-run issue identity arrives in
segment 3.

### Steps

1. **Connect the local entry to a live pull request.** The `review` command
   accepts a repository and a pull request number, re-reads the pull request
   at the actual start, and records the identity and commits of that run. It
   takes the head commit from the API, never from the event payload or the
   Actions merge ref. Draft, closed, and fork pull requests produce `skipped`
   with a reason. The run reads its rules from the frozen base commit, so a
   pull request edit cannot change them. The first live check compares a real
   pull request run with the same run from a local checkout.

2. **Build the two-job workflow.** The root Action runs the fixed product
   program in `review` or `publish` mode. The reusable workflow calls the
   Action from a review job with read access and from a publish job with
   comment write access. The model secret goes only to the review job. The
   caller workflow covers the pull request events and a manual dispatch input
   for the pull request number. The caller workflow lives in
   `examples/caller.yml`. Callers pin the workflow commit, and the workflow
   pins the Action commit. Pull request content only becomes analysis
   material. It never runs as product code.

3. **Hand one validated package from review to publish.** Each review run
   writes a result file and a run manifest. The manifest binds the package to
   the repository, the pull request, the commits, the product and runtime
   versions, the prompt and configuration hashes, the model identity, and the
   result digests. The review job uploads the package even when it fails. The
   publish job downloads only the current run's package, validates its
   identity, schemas, commits, and citations, and writes nothing when
   validation fails. A digest alone does not make a package trusted. A missing
   package produces a failure note from the review job result. A failure note
   never makes a failed review job green.

4. **Map run states to feedback.** `complete` means the agreed scope finished,
   with or without issues. `partial` means work remains, and verified partial
   results may appear. `failed` means the run produced no usable result.
   `skipped` means the review never started. The last successful report stays
   available after a later failure. The whole run keeps one 300-second budget,
   with phase caps inside that total. The product retries a transient 429 or
   network error at most twice, and the retry time comes from the same budget.
   If an accepted prompt times out, the worker recovers it from the same
   session and never resends it. The outer layer never retries an accepted
   run. Credential and model configuration errors fail outright. A phase
   without a valid result-tool submission fails. Rejected tool arguments can
   receive feedback inside the original SDK loop and budgets.

   Progress goes to the Actions logs and the job summary. The pull request
   comment changes only at the end. Round count, token use, and output caps
   are observable stop conditions, not a billing cap.

5. **Render and publish deterministically.** The summary comment carries a
   fixed product marker, the repository and pull request identity, the head it
   covers, the run link, the status, and the readable issues. Model text is
   escaped as plain content. The publisher finds its own comment by bot
   identity and marker, updates it when present, and creates it only when
   absent. A lost create response is reconciled by reading the comment list
   first. The product never creates a second comment after an uncertain
   response. Duplicate markers produce one canonical comment and a reported
   count. The product updates its own comments and never modifies human ones.

6. **Keep continuous pushes and the publish boundary honest.** One
   concurrency group covers a product, a repository, and a pull request, with
   `cancel-in-progress: false` and the default single pending slot. Every
   start re-reads the pull request. Before a write, the publisher re-reads the
   open state and the base and head. A mismatch marks the run stale and keeps
   the valid report in place. Only a matching run and attempt may publish.
   After the write, the publisher checks the commits again and marks a changed
   head stale. The check and the write are not atomic, so the product promises
   commit-bound reports and stale handling, not an always-current report. A
   base update does not necessarily trigger the product event, so the manual
   rerun path stays documented.

### Acceptance

| Input or action | Expected result | Evidence |
| --- | --- | --- |
| Open a defect PR, then a normal PR, on the self-built Java repository. Rerun manually. | Automatic and manual runs use the same program. The report matches the API's current SHA, and a rerun updates the same comment. | Both PRs, the workflow runs, artifacts, comment IDs. |
| Model refusal, invalid key, simulated interruption, with and without usable stage results. | The comment shows `failed` or `partial`. A zero-issue `complete` shows differently. A previous valid report stays identifiable. | The three comment kinds, job summary, stage results. |
| Fail the review job before upload. In another run, fail the comment API. | The first case gets a failure note from the publish job. The second keeps a failure and a downloadable artifact in Actions. | `needs` result, run logs, artifact links. |
| Push H2 while analyzing H1. In another run, pause after publish validation, then push H2. | The first run blocks H1. The second writes, marks H1 stale, and the next run updates it. | The SHAs before and after publishing, comment content, run timeline. |
| Simulate a create that succeeded but whose response was lost, then rerun publishing. | The retry finds the original comment by marker and updates it. The product comment count does not grow. | Fault injection record, comment IDs, the PR comment list. |
| Feed the publisher a wrong PR, a wrong attempt, or a corrupt package. | Publishing rejects it with the reason. The current valid report is not replaced. | Publish behavior tests, rejection logs. |

Fault injection lives in API and runtime adapters under tests. The public
commands gain no "write arbitrary state" entry point.

## Segment 3: incremental review and finding follow-up

Segment 3 adds stable finding identities, rechecks, author feedback, and
confirmed checkpoint publication. Its implementation order is state and
publication, scope selection, shared budgets and rechecks, feedback and
matching, then capacity and recovery.

Each checkpoint includes its local checks and required evidence. The final
checkpoint splits live verification into two layers: seven local live-model
runs (`L1`–`L7`, limit 8 with at most one diagnosed infrastructure replacement)
for the full A/B finding lifecycle, followed by three hosted GitHub Actions
workflow calls (`G1`–`G3`, limit 4 with at most one diagnosed infrastructure
replacement) for pinned workflow execution, real permission reads, and
incremental comment publication. The design defines the detailed contracts and
pass conditions.

See [the Segment 3 design](docs/segment-3-design.md). Checkpoints 1 through 4
are implemented on `feat/segment-3` (comment state format `schemaVersion: 2`,
confirmed checkpoint publication, incremental scope selection, shared
600-second budget and due-finding rechecks, authorized feedback, and
retained-finding matching). Checkpoint 5 capacity limits, damaged-state recovery,
and the Java lifecycle fixture are implemented. Its deterministic checks and
all ten live cases passed on 2026-12-05. See the
[accepted candidate](docs/segment-3-design.md#accepted-candidate) for the fixed
versions, evidence scope, and remaining integration review.

Segment 3 completes the core finding-tracking, recheck, and disposition state
machine. Per "Segment overview" above, while the product remains unreleased,
Segment 4 may evolve the existing `CommentState` schema directly (such as adding
a bounded opt-in churn counter and `/ai-review` active trigger support) instead
of adding compatibility layers or indirect API workarounds, while still adding
no multi-write comment mechanics, open-ended chat protocols, or standalone
databases. Durable local history belongs in Segment 4's append-only JSONL store.
Cross-PR tracking, multi-repository analytics, and standalone database backends
remain out of scope for the first release.

## Segment 4: local JSONL history, orchestration, and eval-driven tuning

### Goal

A developer and maintainer get durable local append-only JSONL history for
reviews and evaluations, can replay fixed defect cases with one command, and can
measure, rather than guess, whether independent verification, concurrent
specialist discovery with change-scope tiering, prompt edits, and tiered model
routing improve precision, recall, latency, and token cost. This segment must
produce durable local history, controlled architectural and verification
comparisons, one evidence-based prompt change, and a real model comparison
(including tiered discovery/verification routing). It does not assume that every
complex mechanism pays off; a simpler configuration wins whenever added cost or
latency fails to improve measured quality.

### Steps

1. **Add local append-only JSONL history outside target repositories.** Create a
   local store module (e.g., `src/local-store.ts`) that appends structured JSONL
   run records to a user-local data directory (`$XDG_DATA_HOME/ai-code-review/`
   or `~/.local/share/ai-code-review/`, overridable via config/env for tests)
   strictly outside any target Git checkout so ambient instructions never leak
   into SDK tools. Physically separate ephemeral local `review` shards
   (`journals/review/`) from pinned evaluation batches
   (`journals/eval/<batchId>/`), prefix shard filenames chronologically for
   newest-first early-stop queries, and append a `shard-sealed` marker on clean
   close. Do not add a database server, SQLite, automatic background GC, or
   monthly compaction.

   Record immutable per-run entries for both local `review` and `eval` runs:
   run ID, timestamp, repository identity, frozen commits, product/SDK/prompt
   hashes, model routing, orchestration mode, status, coverage, verified
   findings, stage durations, and settled or unknown token usage. Add minimal
   local inspection and maintenance commands (`bun run history` with newest-first
   early-stop, `bun run history -- prune` defaulting to dry-run over sealed
   `journals/review/` shards only with `--apply`, never touching pinned
   `journals/eval/`, plus `eval report` / `eval compare`) so a developer or
   maintainer can list past runs, bound local disk growth, and compare versions
   from disk after temporary directories or 7-day Actions artifacts are gone.
   Keep secrets out of JSONL logs and restrict directory/file permissions
   (`0700` / `0600`).

2. **Grow the fixed cases into a small decidable set ("incidents as evals").**
   Add `src/eval.ts` and `evals/cases.json`, and add an `eval` command to the
   CLI. Keep the segment 1 cross-file `null` case and add three more scenario
   families: condition branches, return-field compatibility, and computed
   results. Each scenario has at least a defect change, a normal change, and a
   fix change. Also build independent acceptance scenarios with different
   business conditions and code structures, so the development and acceptance
   sets each cover four families. Group everything by root-cause family, and put
   near rewrites and fix versions in the same group as the original. The
   starting target is 8 scenario families and 24 change snapshots. That is an
   execution size, not a statistical claim.

   Each case records the input commits, the expected defect and trigger path,
   the business rule, the normal or fix rationale, the human adjudicator, and
   the date. Self-built Java tests and code walkthroughs confirm the truth. The
   controller owns the labels, and model input contains only material the
   product can normally obtain. Acceptance labels stay in a separate directory,
   and the snapshot builder never copies them. Segment 3's multi-round state and
   segment 2's failure and publishing cases enter the engineering regression
   too, but stay separate from the model quality statistics. Any real defect or
   false positive surfaced in later trials enters this fixed suite as a
   regression case.

3. **Save phase artifacts, append JSONL eval logs, and fix comparison rules.**
   `eval` reuses the real `review` flow. Never build a parallel model pipeline
   for evaluation. Pin the runtime, the code, the prompts, the orchestration
   mode, the model routing, and the config versions for each batch. Write
   `cases.jsonl`, `judgements.jsonl`, `metrics.json`, and `summary.md` to the
   batch directory and register the batch in the local JSONL store. Keep per
   case the candidates, verifications, publish filtering, coverage, usage, and
   duration. A human adjudicates TP, FP, and FN per root cause and trigger. A
   newly found unlabeled issue is adjudicated before the label version updates,
   and an undecidable one is listed apart. A deduplicated root cause counts
   once, and repeated feedback is tracked separately.

   Fix comparison definitions and acceptance rules before reading numbers. The
   summary includes at least: adjudicated precision as `TP/(TP+FP)`, recall on
   known defects as `TP/(TP+FN)`, the share of normal changes that received a
   wrong suggestion, verification false kills, the recheck correctness rate for
   `persists` and `addressed` with the `unknown` share, the counts of complete,
   partial, and failed runs, per-stage and total duration, and tokens with
   available cost. A miss caused by a failed run or an exhausted budget still
   counts in the known-defect denominator. A zero denominator is reported as
   N/A, and every ratio lists its raw counts and pending adjudications.

   Write the initial acceptance rules into the batch config. Reject a
   configuration if verification or orchestration introduces a new miss on a
   labeled high-impact functional regression. A recall drop on ordinary defects
   is considered only when the impact is confirmed per case, the false-positive
   reduction is proven valuable, and the Segment 3 budget policy holds. If usage
   or wait time grows without a quality improvement, keep the simpler
   configuration. Numeric thresholds for automated decisions are written down
   before use. With a small sample, decide per case with raw counts. Store
   prices by model and date. Without prices, compare tokens and never invent an
   amount.

4. **Run controlled architecture experiments on the shared snapshot.** Measure
   both verification and discovery orchestration under the same frozen budget
   policy rather than assuming added complexity helps:

   - **Control A (paired verification control).** From one discovery round's
     candidates, run arm A with program validation and rendering only, and arm B
     with independent verification followed by the same validation and
     rendering. Keep the snapshot, discovery prompt, model, candidates, and
     publish cap identical. First isolate what verification does to existing
     candidates, then run full A and B flows under the same Segment 3 budget
     policy to measure budget squeeze. Arm A is eval-only.
   - **Control B (monolithic versus concurrent specialist discovery and change
     tiering).** Compare the baseline single discovery session against a
     coordinator that classifies change scope (`trivial`, `lite`, `full`) and
     fans out 2 to 3 focused specialist sub-reviewers (for example: null and
     boundary safety, branch/filter logic, and compatibility/computed results)
     reading the same prepared read-only snapshot directory (`material/`) without
     duplicating full diffs across prompts, followed by independent verification
     for deduplication and noise filtering. Share the same total budget and tool
     caps. Promote specialist fan-out or change tiering to the product default
     only if measured precision, recall, latency, and token cost beat the
     simpler baseline.

   Repeat each development case at least 3 times and keep every raw result and
   its spread in the local JSONL logs. Count separately discovery misses,
   verification exclusions of true issues, `unknown` results, and losses to
   dedup and the publish cap. A human adjudicates common errors across discovery
   and verification together, because separate sessions are not a statistical
   independence guarantee.

5. **Adjust one prompt from a real failure, compare models (including tiered
   routing), and add loop guardrails.** Pick one reproducible false positive,
   miss, or output problem from the development set, and locate whether the
   input material, discovery constraints, or verification conditions need the
   change. Submit the first and revised prompt, and keep the run that triggered
   the change. Adjust one key factor at a time and rerun the same development
   batch. When no quality defect exists, a real adjustment may instead target
   observed verbosity, cost, or stability. Never fabricate a failure or a gain.

   After prompts and orchestration settle on the development set, run the
   independent acceptance set. When acceptance exposes problems, record that
   this set has now been observed. The next formal confirmation needs a new
   retained scenario, and a repeatedly tuned set is never called unseen.

   Run the model comparison after prompts and budgets are fixed. Compare at
   least: (a) the current primary model for both phases, (b) one cheaper
   candidate from the same provider for both phases, and (c) a **tiered pair**
   using the primary model for discovery and the cheaper/faster model for
   independent verification and noise filtering (teams wanting cross-vendor
   mixes may route via an OpenAI-compatible gateway such as OpenRouter or
   LiteLLM under one endpoint and key). Run the same batch and repeats,
   recording exact model IDs, parameters, and access. Before freezing the
   comparison batches, ensure runtime token accounting counts total billed
   input tokens (uncached plus cache read/write) and total output tokens
   (visible plus reasoning) so cached or reasoning models are not undercounted
   in usage ratios. Apply step 3's quality, latency, and usage rules to pick
   the default and switch conditions. A newer model number alone is never a
   reason to switch.

   Refine the default PR trigger workflow and add a lightweight churn guardrail:
   default `examples/caller.yml` to Mode 1 — automatic initial review on
   `opened`, `reopened`, and `ready_for_review` (removing `edited` and omitting
   `synchronize` by default to avoid burning caller tokens on WIP pushes),
   paired with an authorized in-PR `/ai-review` (`issue_comment`) active trigger
   (verified `write`/`admin` collaborator, PR-only, exempted from feedback
   command rejections) and `workflow_dispatch`. For repositories that opt into
   `synchronize` automatic push reviews, add a lightweight `CommentState`-backed
   (`schemaVersion: 3`) churn guardrail that counts consecutive unconverged
   automatic runs, pauses excess follow-ups before Git fetch or model calls with
   zero comment writes, and leaves `/ai-review` and `workflow_dispatch` always
   available.

6. **Let local JSONL iteration drive the release candidate.**
   `bun run eval -- --suite dev --config <config> --out <batch-dir>` and
   `--suite acceptance` read a frozen case list, append records to the local
   JSONL history, and produce recomputable reports. Run the deterministic
   engineering regression first, then only the model cases touched by the
   change. Never rerun everything for every small edit. A release candidate
   needs the independent acceptance batch plus the state and publishing
   regression. The output report states what changed, which cases moved, the
   cost in time and money, which orchestration and model routing are kept, and
   the remaining limits, all taken straight from the batch data.

### Acceptance

| Input or action | Expected result | Evidence |
| --- | --- | --- |
| Run local `review` and `eval`, delete temporary scratch output, then query and prune local history. | Append-only JSONL records persist outside the target repository (`0700`/`0600`, zero secrets) in separated `journals/review/` and pinned `journals/eval/<batchId>/`; newest-first queries remain fast and `history prune` (dry-run default, `--apply`) cleans only expired sealed `review` shards without touching `eval`. | Local JSONL store tests, permission and secret-sentinel checks, history listing and prune output. |
| Run the development set and the independent acceptance set. | Labels never appear in model material. Every case traces to fixed commits and a human basis. | Input manifests, case grouping, adjudication records. |
| Run Control A (paired verification) and Control B (monolithic vs concurrent specialists + change tiering) under the same budget. | Verification filtering, false kills, specialist gains, and budget squeeze are separated with one consistent time and token measure; the chosen default matches the recorded rules. | Paired IDs, stage JSON, per-run JSONL records, summary computation, decision note. |
| Perform one real prompt change and a multi-model comparison (including tiered discovery/verification routing). | Before/after differences and model-routing choices have raw evidence; reverting or keeping the simpler baseline is acceptable when gains do not pay off. | Prompt commits, failing sample, comparison batches, selection conclusion. |
| Add samples with failures, `unknown` results, duplicate root causes, pending adjudications, and zero denominators. | Metrics recompute by hand, and quality is never inflated by dropping failed or pending items. | Metric unit tests, raw counts, `metrics.json`. |
| Replay a fix, an unfixed issue, a location change, a budget interruption, `/ai-review` active trigger, and opt-in `synchronize` churn pause. | Recheck correctness and `unknown` share stay separate, authorized `/ai-review` triggers manual recheck cleanly, and opt-in `synchronize` churn pauses via `CommentState` (`schemaVersion: 3`) with zero comment writes while preserving manual reruns. | State, trigger authorization, and guardrail regression results, recheck adjudications. |

## Segment 5: release and frictionless independent onboarding

### Goal

A person who never worked on this project, with repository configuration
permission, onboards against a fixed version in minutes using the Mode 1
default workflow, receives a quiet high-signal report on PR open/ready, pushes a
fix and triggers an active `/ai-review` recheck (or optionally enables automatic
`synchronize` follow-ups with the churn guardrail, and optionally exercises a
copy-pasteable disposition command), and recovers from a failure. The maintainer
holds one complete release and trial record, with facts measured from this
release and this trial.

### Steps

1. **Polish the onboarding interface and release a fixed version.** Complete
   the root `README.md`, `examples/caller.yml`, and a configuration sample.
   Lead with the **Mode 1 default loop** (copy `caller.yml`, set model key and
   variables, open a PR or mark it ready for review, read 1 to 5 verified
   findings, push a fix and comment `/ai-review` for recheck — plus document the
   one-line `synchronize` opt-in for teams wanting automatic rechecks on every
   push, guarded by `automatic-follow-up-limit`). Document
   `/ai-review <FINDING_ID> ...` slash commands as an optional advanced
   disposition workflow, and render ready-to-copy command examples beside open
   findings in the PR comment so users never have to assemble 64-hex IDs by
   hand. Cover the supported scope, the model secret and model ID (including
   single-key OpenRouter/LiteLLM gateway usage), the automatic and `/ai-review`
   / `workflow_dispatch` triggers, the local JSONL history path and `history prune`
   for CLI users, the run budget, the caller-pays cost, the common configuration
   errors, and the rerun path. Document the storage boundary clearly: PR state
   stays in one canonical PR comment, Actions artifacts serve 7-day transport
   and diagnostics only, local CLI and eval runs append to user-local JSONL
   files (`journals/review/` vs pinned `journals/eval/`), and the first release
   includes no standalone backend, database server, or cross-PR analytics. Draft
   and fork PRs are skipped by default, and no permission escalation goes around
   the scope. Every example comes from the working workflow, and no placeholder
   that cannot run stays in the docs.

   Ship and verify the Action version A first, then the reusable workflow
   version B that references A, and have callers pin B to a commit SHA.
   Pin any third-party Action to a reviewed commit, with its name and
   version noted. The release pins Bun, the OpenCode packages, and the
   lockfile, and ships the segment 4 prompts and the default model
   configuration. Before release, run the regression and one full loop on a
   real PR, and save the tag, the SHA, and the results.

2. **Complete one independent onboarding and fix.** The user configures the
   secret and the model in their own Java repository, adds the caller
   workflow, opens a defect PR, reads the report, commits a fix or a
   fixed-format disposition, triggers the recheck (via `/ai-review` under
   Mode 1 or automatic push if `synchronize` is enabled), and reruns via
   `workflow_dispatch` once. Record the onboarding window, the help requests, the
   configuration failure points, and the final report. This is separate from
   single-review latency. The developer provides docs and answers only.
   Only actual independent completion counts. If nobody participates yet,
   the item stays open, and a developer demo does not substitute.

3. **Fix one round from real feedback and regress it.** Pick one real
   problem from the trial and thread one run ID through the snapshot and
   retrieval, the candidates, the verification, the state merge, and the
   publishing. When no offline-versus-live gap has appeared, exercise the
   diagnosis path with a clearly labeled drill, such as a missing
   repository rule or a wrongly clipped diff, and never write it up as a
   real user incident. After the root cause is known, fix that module, add
   the case to the development regression, rerun the affected cases, and
   release the revision. Never change the prompt, the model, and the
   publishing logic at once over one feedback, or the cause is lost.

4. **Produce measured conclusions from the raw records.** The window runs
   from the release candidate's first onboarding test to the end of this
   trial round. Record the dates, the repositories, the deduplicated PR
   count, the snapshot count, and the run count. Quality uses the segment 4
   adjudicated cases. Online coverage is the share of in-scope PRs whose
   latest matching snapshot has a complete report at observation time.
   Feedback latency runs from the trigger to the successful report write,
   split into queue, prepare, analyze, and publish. Failed, cancelled, and
   stale requests report their own terminal state and latency, and their
   cost counts too. Adoption and fixes count only with an explicit
   disposition and enough observation time. `defer` is not a code fix.
   Without a comparable human-review experiment, never claim saved hours.
   A small sample reports raw counts and medians, never inflated to a
   team-wide gain.

### Acceptance

| Input or action | Expected result | Evidence |
| --- | --- | --- |
| The user onboards from an empty configuration against the pinned SHA. | Without touching the product source, the user receives a first valid report for the current commit. | The caller workflow, versions, configuration records, the first report. |
| The user commits a fix, adds a disposition, and reruns manually. | The original number is rechecked, the disposition applies, and a rerun never creates a duplicate summary comment. | PR commits, replies, state, comment IDs. |
| The user hits a configuration, model, or publishing failure and recovers by the docs. | The error source and the rerun entry are findable, and the last result and current state stay clear. | Help requests and failure points, the recovered workflow run. |
| One piece of feedback, or one labeled drill, is traced and regressed. | The root cause lands in one stage, the fix has matching verification, and the record says whether it was a real usage problem. | The original run, the revision commit, the regression batch. |
| The outward results recompute from the raw batch and trial records. | Sample sizes, windows, denominators, endpoints, and data sources agree, and the conclusions map to implementation. | Eval reports, Actions timings, PR records, commits. |

## Maintaining this plan

Keep source, tests, prompts, fixed fixtures, and truth labels in the
repository. Keep run artifacts outside it. This plan defines scope, order,
dependencies, and acceptance criteria. Each segment design describes its
implementation. Each pull request records its discussion, checks, review
outcome, and status. Link to those records rather than duplicating them here.

For Segment 3, maintain detailed contracts and acceptance evidence in
[its design](docs/segment-3-design.md). Keep the Segment 3 entry here as a
short summary of scope, checkpoint order, acceptance boundary, and status.
Do not duplicate the full criteria.

When a segment's real implementation differs from a step written here, update
the step in the same pull request that changes the behavior. When a segment
finishes, move its state into "Current state" and cite the pull request.
