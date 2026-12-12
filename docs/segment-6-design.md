# Segment 6 design: review correctness, coverage, runtime reliability, and telemetry

Status: C1 and C2 implementation are present on `feat/segment-6`. Local
deterministic checks and separate provider-backed acceptance have passed. Hosted
acceptance remains pending; Segment 7 is still gated on its review. This document
defines the current implementation contracts.

## 1. Inherited baseline and proposed change

### 1.1 Inherited baseline at `581db91`

Segment 5 merged into `main` in PR #22 at `581db91`. The release tag
`v1.0.0` resolves to `5799e2a`, the release commit included by that merge.
[The Segment 5 design](segment-5-design.md) and
[release results](segment-5-release-results.md) record its acceptance.

The current source establishes these constraints:

- `src/runtime/contracts.ts` caps the shared `ReadBudget` at 512 KiB.
  `src/runtime/context-limits.ts` distinguishes bounded pagination from material
  truncation. Pagination alone leaves `pending` false.
- `src/runtime/request-policy.ts` gives each wire attempt a fresh deadline within
  its immutable phase deadline. Retry admission reserves its delay and send
  window. `MAX_ATTEMPTS` is three. `classifyRequestError` records `failureClass`.
- `src/contracts.ts` already admits `skipped`, but coverage combines omissions
  in `omittedPaths`. `candidateSchema` requires a head-side change location.
  `codeReferenceSchema` already supports `side: "merge-base"`.
- `allocateFindingIds` in `src/state.ts` sorts findings, but its final tie-break
  hashes the complete candidate, including the model-supplied ID.
  `selectDisplayCandidates` in `src/contracts.ts` removes duplicates before display.
- `src/context.ts` already reads tree sizes with `ls-tree`. It still reads each
  blob through synchronous `cat-file`. `src/github.ts` also repeats blob reads.
- `src/runtime/opencode-v227.ts` merges cache tokens into input and reasoning
  tokens into output. It collects review output after the turn closes.
  `ReadRecord` does not persist the returned first and last line numbers.
- `CommentState` is version 3 in `src/state.ts`. `src/comment.ts` uses
  `base64url`. Local history frames are version 1 in `src/local-store.ts`.
- `src/cli.ts` keeps `--base` explicit. Local defaults are the current directory,
  `HEAD`, and a private automatic output directory. These defaults remain.

### 1.2 Proposed change

This segment makes coverage and runtime evidence truthful across local review,
PR publication, and durable history. It coordinates one product and history
schema change. It adds deterministic planning and read-only telemetry.

The runtime retains Segment 5's read budget, pagination semantics, clocks,
retry limits, and default routing. Segment 7 owns the evaluation redesign.
Segment 6 does not change evaluation schema versions or promotion rules.

## 2. Caller-visible usage

### 2.1 Planning without model work

The proposed commands are:

```sh
	bun run src/cli.ts --plan --base <rev> [--repo <path>] [--head <rev>]
	bun run src/cli.ts review --plan --repository <owner/name> --pr <number>
	bun run history -- telemetry [--format json|text] [--since <date>]
```

`--plan` writes one deterministic JSON object to standard output. It includes
resolved snapshot SHAs, changed paths, included paths, `excludedPaths`,
`incompletePaths`, matched noise rules, force-review overrides, patch budgets,
context budgets, secret-free model routes, and a nullable `skip` reason.
Arrays use a canonical bytewise order. The plan contains no run UUID or wall
clock timestamp. Identical frozen inputs produce identical output.

Planning does not require a model API key. An absent route appears as
`unconfigured`, with missing variable names. A configured route contains only
validated provider, endpoint, model, and parameter values. Invalid supplied
route values cause an input error without echoing their values.

Planning creates no output directory, opens no journal, and appends no history.
PR planning can read GitHub and fetch fixed commits into a disposable private
workspace. It requires repository read access where necessary. It publishes
nothing and removes that workspace after success or failure. `--out` is invalid
with `--plan`. A plan exits `0` after successful classification, including
`skipped` or explicitly incomplete material. Invalid inputs, an unresolvable
snapshot, or a failed snapshot transport exit `1`.
PR planning returns a zero-work skip for fork, closed, or draft PRs before any
repository fetch. Eligible PR plans classify the full fixed snapshot without
loading incremental checkpoints or due rechecks.

### 2.2 Review and history output

Ordinary review keeps its existing command forms and exit behavior. Complete,
partial, and skipped local reports exit `0` when history commits successfully.
A failed review or failed history persistence exits `1`. Reports distinguish
intentional exclusion, incomplete work, and no reviewable work. A skip is never
a clean-review claim. PR reports retain fixed-SHA links, including deletion
anchors on the merge-base side.

Telemetry reads only version 2 history frames. JSON is the default format.
`--since` accepts an ISO calendar date or a timestamp with an explicit offset.
A date means midnight UTC, inclusive. Invalid dates exit `1`.
The summary groups terminal states, exclusion reasons, incomplete reasons,
known token subtotals, unknown usage counts, steps, returned line spans,
salvaged sessions, and breaker events. It never invents token prices.
An empty store produces an empty summary and exits `0` without creating files.
Corruption, conflicts, and unsupported frames produce diagnostics and exit `1`.
An incomplete tail stays explicit and does not count as a completed run.

## 3. Module ownership and input boundaries

| Owner | Responsibility and boundary |
| --- | --- |
| `src/context.ts` | `analyzeContext` resolves commits, base rules/configuration/attributes, path admission, and bounded in-memory material without creating an output directory. `prepareContext` exports that result atomically. Git output and repository content remain untrusted until parsed. |
| `src/github.ts` | Fetches authorized fixed snapshots and rereads publication citations. It uses the same bounded blob reader and read-only context analysis as local preparation; publication does not export temporary material. |
| Proposed `src/git-blobs.ts` | Owns asynchronous batch framing, size admission, process cleanup, and bounded output. It accepts validated object IDs rather than revision expressions from model text. |
| Proposed `src/coverage.ts` | Owns pure exclusion precedence, force-review rules, disjoint coverage records, and skip derivation. It performs no Git or model I/O. |
| `src/contracts.ts`, `src/phase-validation.ts` | Own candidate structure, fixed-source checks, exact excerpts, verification completeness, and valid deletion anchors. |
| `src/finding.ts`, `src/state.ts`, `src/comment.ts` | Own stable identities, compaction receipts, terminal state, and bounded comment serialization. The publisher independently validates proposed state. |
| `src/runtime/contracts.ts`, `src/runtime/context-limits.ts` | Own strict worker messages, nullable metering, and actual returned line spans. |
| `src/runtime/opencode-v227.ts`, `src/runtime/review-output.ts`, `src/runtime/request-policy.ts` | Own validated submission capture and salvage, usage settlement, and one process-local breaker across concurrent sessions. |
| `src/history-wire.ts`, `src/local-store.ts` | Own independent storage contracts, frame version 2, integrity, and read-only history scans. Domain types do not bypass wire validation. |
| `src/cli.ts` | Owns plan dispatch before journal allocation and model initialization. It invokes history reads and renders telemetry. |
| `src/handoff.ts`, `src/publish.ts` | Own versioned handoff validation and fixed-snapshot publication. These consumers change with the product contracts. |

The import boundary in `scripts/check-boundaries.ts` remains authoritative.
The shared review engine performs no history or GitHub publication I/O.
Proposed files above are implementation destinations, not existing modules.

## 4. Data contracts, identities, and impossible states

### 4.1 Coverage describes policy and execution separately

Every changed path has a canonical record tied to its snapshot and diff range.
The record contains its old path, new path, change status, source object IDs,
patch digest, and changed line intervals on each side. Renames preserve both
paths. Incremental discovery records its selected range separately from the
full PR range. Each change records nullable `fullDeletedPath` and full-range `fullDeletedLines`.
The full merge-base-to-head diff and merge-base-to-checkpoint rename mapping
identify the original path across checkpoint renames, including later deletions.
The admitted original path is exported under `merge-base/`; discovery and
publication validate the same full-range deletion anchor. Required-path and
missing-required handling keeps the Segment 3 semantics.

`excludedPaths` contains intentional policy exclusions with rule IDs and source
provenance. `incompletePaths` contains unavailable or unfinished material with
structured reasons. Examples include unsafe paths, non-regular files, unreadable
objects, unsupported text, and file, patch, snapshot, or runtime limits.
A changed path cannot be both excluded and incomplete. A runtime failure on an
admitted path moves its final coverage to incomplete. A separate admission
record preserves the earlier decision.

`complete` requires no incomplete paths, unresolved candidates, unpublished
keeps, pending tool pages, or stage errors. Excluded paths alone do not prevent
completion. Informational notes no longer imply incomplete coverage.
`skip` is present exactly when the review terminal is `skipped`. Its reasons
are `no-changes` and `all-paths-excluded`. It requires zero admitted work and
zero incomplete paths. Due rechecks count as work. A missing material set can
never become `skipped` merely because no file reached the model.

### 4.2 Force-review rules precede noise exclusions

A committed rule registry classifies generated, vendored, and noise paths.
It does not import GitHub Linguist's `vendor.yml`. In particular, `.github/`
and `testdata/` are not blanket exclusions.

The force-review allowlist overrides every generated, vendored, and noise rule:

- Database migration directories and every SQL file.
- `.github/workflows/**`.
- Terraform sources, Kubernetes manifests, and Helm charts.
- `CODEOWNERS` at any supported repository location.
- Dependency manifests, including `package.json`, `Cargo.toml`, `pom.xml`,
  `build.gradle*`, `go.mod`, and `pyproject.toml`.
- Manifests adjacent to lockfiles and all `.gitattributes` files.

The registry defines explicit globs and bounded content recognizers for these
classes. Kubernetes recognition checks manifest structure without executing
YAML tags. The classifier indexes lockfile directories and Helm/Kustomize roots
once per policy. For noisy YAML/JSON without a path force rule, context analysis
inspects regular fixed-tree text only when its byte size fits the snapshot limit,
using at most the first 65,536 characters. It checks head and checkpoint content
before merge-base content. Sensitive and unsafe paths are never content-probed.
Plain structured noise stays excluded. Root `Chart.yaml` covers only chart
metadata, values, templates, charts, and CRDs; root Kustomize covers its marker.
A paired manifest cannot inherit a
lockfile's noise exclusion. Every match records a stable rule ID. The minimum registry is:

| Rule | Required patterns or recognition |
| --- | --- |
| Migrations and SQL | `**/migrations/**`, `**/migration/**`, `**/db/migrate/**`, `**/*.sql`, and explicitly configured base-commit migration roots. |
| Workflows and ownership | `.github/workflows/**` and any file whose basename is `CODEOWNERS`. |
| Terraform | `**/*.tf`, `**/*.tf.json`, `**/*.tfvars`, and `**/*.tfvars.json`. |
| Kubernetes | YAML or JSON with Kubernetes `apiVersion` and `kind`, plus `kustomization.yaml`, `kustomization.yml`, and resources under declared kustomization roots. |
| Helm | `Chart.yaml`, `Chart.lock`, `values*.yaml`, `values*.yml`, and all files under a non-root directory identified by `Chart.yaml`; a root marker covers only chart-specific paths. |
| Manifests | The dependency manifests listed above, plus `Gemfile`, `composer.json`, `requirements*.txt`, `Pipfile`, `setup.py`, `setup.cfg`, and workspace manifests adjacent to recognized lockfiles. |
| Attributes | Any file whose basename is `.gitattributes`. |

The allowlist overrides noise policy, not path confinement, secret handling,
or byte limits. An allowlisted file blocked by those boundaries is incomplete,
with the force-review match still recorded.

The base `review.config.json` can set `migrationRoots` to at most 128 normalized
relative paths. Only these base-commit roots enter the force-review policy.
Malformed roots grant no exclusion.

Attribute exclusions, when available, use only
`git check-attr --source=<baseSha>` for `linguist-generated` and
`linguist-vendored`. The reader uses an isolated Git directory without ambient
attribute files. It never resolves those attributes from head, the index, or
the working tree. If Git lacks `--source`, attribute exclusions are disabled
and paths stay admitted. The plan records that limitation.
PR edits to `.gitattributes` remain reviewable. A bounded inspection of their
added rules flags attempts to downgrade reviewed source files. This diagnostic
never grants the head revision authority to exclude files.

### 4.3 Finding identity and citation validity

The program assigns canonical candidate identities before independent
verification. It retains every raw candidate occurrence and a mapping to its
canonical identity. Stable ordering uses snapshot, side, path, line range,
normalized root cause, and content digest. It excludes model IDs and arrival
order. Exact duplicates share a canonical group but retain separate occurrence
IDs. Model IDs remain submission labels. Program-owned canonical and occurrence
IDs are supplied separately to verification and retained with raw occurrences
in history. Duplicate counts therefore preserve raw multiplicity before display dedup.

`allocateFindingIds` retains the existing generation and increasing-number
format. Its deterministic tie-break uses canonical candidate content.
Existing matched findings retain their IDs. Sorting cannot renumber prior
findings. New allocations are identical under candidate-order permutation.

A merge-base change location is valid only when its referenced interval overlaps
a deleted interval in the fixed diff. Head locations still require admitted
changed-head material. Both sides require a regular fixed source, a valid line
range, and an exact excerpt under `validateReferences` normalization.
Verification still names exactly the discovered candidate set. Every published
issue still has a matching `keep` with evidence. The publisher repeats source
and diff checks independently. Removing the head-only schema refinement alone
is not sufficient.

Citation diagnostics carry stable codes for absent source, wrong side,
out-of-range lines, excerpt mismatch, and anchor outside the diff. They name
fixed SHAs and safe paths without embedding secret source text.

### 4.4 Single product and history schema cutover

| Contract and owner | Baseline | Segment 6 target |
| --- | --- | --- |
| `commentStateSchema`, `src/state.ts` | 3 | 4, with coverage, skip state, and compaction receipts. |
| Comment encoding, `src/comment.ts` | `base64url` | Canonical padded standard `base64`. |
| Local frame, `src/local-store.ts` | 1 | 2, with the final history contracts. |
| `historyUsageSchema`, `src/history-wire.ts` | Merged input and output | Five nullable categories, settlement state, and evidence attribution within frame 2. |
| `reviewResultFileSchema`, `src/handoff.ts` | 3 | 4, because its outcome and proposal embed changed contracts. |
| `runManifestFileSchema`, `src/handoff.ts` | 4 | 4. Its fields and receipt shape remain unchanged. Its paired result parser requires result version 4. |
| Evaluation schemas | Current Segment 4 versions | Unchanged until Segment 7. |

The transport result bump is part of the same cutover, not another development
format. The unchanged manifest remains an integrity envelope over the new
result bytes. No reader accepts the old result schema.

`PRODUCT_MARKER = "ai-code-review:v1"` and
`STATE_TOKEN = "ai-code-review-state:v1"` remain unchanged.
Standard base64 uses `A-Za-z0-9+/=` and cannot contain `--` inside the HTML
comment body. The maximum encoded length becomes `4 * ceil(16_384 / 3)`,
or 21,848 bytes. The decoded 16 KiB limit, visible limit, total byte limit,
and code-point limit still apply. Decoding checks canonical padding, UTF-8,
canonical JSON, identity, and schema version.

Version 3 comments and version 1 history frames fail closed. No legacy decoder,
converter, or silent state rebuild accepts them. `canRebuildOwnedComment` must
not treat an unsupported encoding as permission to overwrite prior state.
Compaction receipts retain finding ID, snapshot, source digest, and the reason
that full details were removed. Compaction cannot turn unknown code state into
addressed state or reuse a finding number.

Verification resolves occurrence identities once over the complete raw discovery
set. Monolithic batches consume that mapping one candidate instance at a time;
specialist batches reuse the full raw merge identities. Batching cannot renumber
an occurrence. Follow-up publication bounds coverage after appending recheck and
pending-match entries. A matching `all-paths-excluded` skip preserves the prior
report, open findings, and unconverged-run counter.

### 4.5 Metering and deadline salvage

Usage retains `uncachedInput`, `cacheRead`, `cacheWrite`, `visibleOutput`, and
`reasoningOutput`. Each available count is a nonnegative integer. A provider
field that is absent remains `null`. The adapter retains field-presence evidence
before any SDK defaulting. An SDK aggregate that cannot distinguish an absent
field from zero is unavailable for that category. It cannot establish raw usage. An unsettled session has `kind: "unknown"`
and a reason. A fully settled session can still have unavailable categories.
Interrupted sessions preserve completed response subtotals in `unknown.settled`,
with one missing count per unsettled response; an interruption with no completed
response has no synthetic settled subtotal. Explicit compatible cache aliases
must agree. Missing aliases remain null. JSON metering buffers at most 1 MiB;
SSE retains its 65,536-character line cap and resumes at the next newline.
Aggregates contain known subtotals and missing-category counts. They do not
substitute zero for missing data or report a partial subtotal as a total.

Session evidence records observed step counts and their source. Unavailable
step counts remain null. `ReadRecord.firstLine` and `ReadRecord.lastLine` describe
only numbered lines actually returned after clipping. Both are null for empty,
failed, or non-line tool output. Pagination remains non-pending. A clipped
line does not prove that its complete source text reached the model. A line-limit
record points to the first clipped line and stays pending until an untruncated
read covers that same line; reading its successor cannot settle it.

The runtime retains at most 24 `acceptedOutputs` (1 MiB of accepted text in
aggregate) and 256 `breakerEvents`, with explicit `acceptedOutputsCapped` and
`breakerEventsCapped` flags. Reaching the accepted-output cap disables salvage
conservatively.
Accepted salvage stores `textDigest`, referencing the accepted output instead of
duplicating its text. Frame version 2 requires both flags.

Validated `review_submit_*` output is captured at acceptance and included in
the next atomic progress record. On a phase deadline, salvage consumes only
accepted submissions from that session, prompt, snapshot, and candidate set.
It does not parse unfinished assistant text. Conflicting submissions, invalid
citations, and content-filter failures remain failures.

A salvaged session retains its deadline outcome and explicit salvage status.
It can supply discovery candidates to remaining verification work, or verified
keeps to a partial report. It never promotes a complete checkpoint. Missing
settled usage remains `unknown`, including when accepted output is useful.
No salvage path starts another model request after the phase deadline.

### 4.6 Shared process-local circuit breaker

`src/runtime/request-policy.ts` owns a map keyed by validated
`(provider, endpoint, model)`. All concurrent sessions in the worker use the
same map. The initial policy trips after three qualifying failures within
30 seconds and opens for 30 seconds. These constants are frozen in diagnostics
and the formal model. They are not new user configuration.

Only `transport`, `timeout`, and `server-error` increment the failure window.
Server errors are HTTP 500, 502, 503, and 529. HTTP 504 is already classified
as timeout. Each wire attempt contributes at most once, even if response and
retry hooks both observe it. HTTP 429 uses `Retry-After` pacing without tripping.
`auth`, `quota`, `invalid-request`, and `content-filter` remain terminal and
non-tripping. Other classes do not trip.

An open breaker rejects new sends without consuming a wire attempt. Already
admitted requests may settle. At cooldown expiry, one session atomically owns
a half-open probe. A successfully settled probe closes the breaker. A qualifying
probe failure reopens it. Late failures from other sessions preserve an active
probe and its ownership. A non-tripping probe failure releases the probe and
retains a bounded cooldown without adding failure evidence. A cancelled probe
cannot retain ownership. Every send still satisfies its own phase deadline,
retry delay, and three-attempt cap. HTTP headers alone cannot close the breaker.
A worker restart creates a closed breaker and retains prior diagnostics only
in history. No breaker state is shared across independent CLI processes.

## 5. Failure, partial, skipped, and terminal states

| Condition | Outcome | Surviving evidence |
| --- | --- | --- |
| No changed paths, or all paths intentionally excluded, with no due rechecks | `skipped`, with a structured reason. | Snapshot, rules, exclusions, and skip receipt. No clean checkpoint claim. |
| Reviewable work finishes with zero findings | `complete`. | Complete coverage and a zero-finding report. |
| Material limits, pending reads, or unfinished verification | `partial` when usable work survives. | Incomplete paths, accepted keeps, and prior complete checkpoint. |
| Phase deadline after accepted output | Salvaged partial work, or failure if no usable phase result survives. | Submission receipts, timeout code, unknown usage, and read spans. |
| Breaker denies new work | Partial or failed according to surviving validated work. | Route key, trip evidence, denied sends, and cooldown state. |
| Invalid citation, conflicting output, or corrupt protocol | Failure at that boundary. | Bounded diagnostics. No invalid issue is published. |
| Unsupported comment, handoff result, or history frame | Explicit unsupported-version error. | Original bytes remain untouched. No automatic conversion. |
| Process crash during a journal write | Incomplete tail, never a completed run. | Previously committed frames and atomic worker progress. |

PR failure and skip publication retain the last usable report and existing
finding state. Neither clears open findings or resets the automatic-follow-up
counter by pretending that review completed.

## 6. Idempotency, retry, recovery, and crash behavior

The blob reader first enumerates `git ls-tree -r -l -z`, then sends unique object
IDs to `git cat-file --batch-check`. It rejects wrong types and oversized objects
before the second pass, `git cat-file --batch`. The content pass parses exactly
the advertised byte count and checks object identity and framing. Memory stays
bounded by admitted content and diagnostic caps.

Git versions at least 2.42 use `-Z`. Older Git uses newline framing with validated
hexadecimal object IDs only. Paths never enter batch request lines. Byte-counted
payload parsing handles embedded newlines and NUL bytes before text validation.
Both framing modes receive the same adversarial fixture tests.

The async `Bun.spawn` reader drains stdout and stderr concurrently while it
writes stdin. Backpressure cannot postpone the absolute preparation deadline.
The absolute preparation deadline covers input writes, all output framing, and
blob digest checks. Only after validated stdout EOF, or on exception cleanup,
does the reader allow at most five seconds for pipe and process settlement,
bounded by the remaining deadline.
It then forces termination and records cleanup failure separately. It never
returns partially framed blobs. Read-only retries reuse the same object IDs
and never extend the run deadline. Snapshot transport failure remains explicit.

Model prompt submission preserves `submitPromptExactlyOnce`. A lost response
checks the original session rather than resubmitting. Salvage keys include the
session and tool call ID, so repeated progress snapshots cannot duplicate output.
Circuit-breaker transitions are synchronous at admission and completion.
Late completions cannot release another session's probe.

History preserves append, sync, and seal behavior. Each run owns its shard.
Telemetry neither repairs nor prunes it. Planning has no durable side effect.
Comment publication preserves compare-before-write and execution ordering.
Compaction produces the same bounded representation for the same state.

## 7. Security and trust boundaries

Git subprocesses retain `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`,
`GIT_CONFIG_GLOBAL=/dev/null`, `-c credential.helper=`, and
`-c core.hooksPath=/dev/null`. The local path receives explicit hardening too.
No batch command enables filters, text conversion, or external diff execution.
GitHub authentication remains confined to the fetch environment.

Prepared material excludes secret-bearing input under the existing policy.
An allowlist match never authorizes secret disclosure. The model reads only
prepared fixed snapshots. `.gitattributes` from a PR is data, not policy.

The two-job GitHub boundary remains. The review job has model access and
read-only repository access. The publish job has comment-write access and no
model key. History, telemetry, plan output, and breaker diagnostics contain no
API keys, request headers, proxy credentials, or unbounded provider errors.

## 8. Invariant ownership and proving checks

| Invariant | Owner | Deterministic proof |
| --- | --- | --- |
| Raw multiplicity survives display dedup, and identity ignores arrival order. | `src/contracts.ts`, `src/state.ts` | Permutation and duplicate fixtures in `src/contracts.test.ts` and `src/state.test.ts`. |
| Deleted anchors retain exact source and matching verification checks. | `src/phase-validation.ts`, `src/handoff.ts` | Deleted-file and deleted-hunk fixtures in `src/discovery.test.ts` and `src/handoff.test.ts`. |
| Force-review paths cannot disappear through noise rules or head attributes. | Proposed `src/coverage.ts`, `src/context.ts` | Adversarial base and head attribute fixtures in proposed `src/coverage.test.ts` and `src/context.test.ts`. |
| Exclusion, incompleteness, and skip states do not contradict each other. | Product, history, and comment schemas | Cross-boundary fixtures in `src/contracts.test.ts`, `src/comment.test.ts`, and `src/local-store.test.ts`. |
| Missing metering never becomes zero. Returned spans describe output. | Runtime contracts and limits | Missing-provider-field, empty-page, and clipped-page cases in `src/runtime/runtime.test.ts`. |
| Salvage requires accepted validated output and cannot claim complete execution. | `src/runtime/opencode-v227.ts` | Deadline races in `src/runtime/scripted-provider.test.ts` and `src/runtime/worker-process.test.ts`. |
| One breaker probe exists per route and every send retains its own deadline. | `src/runtime/request-policy.ts` | Real-hook races, TLA+ models, and sensitivity mutations. |
| Batch I/O cannot deadlock or exceed admitted bytes. | Proposed `src/git-blobs.ts` | Fragmented output, blocked stdin, saturated stderr, malformed lengths, and cleanup tests in proposed `src/git-blobs.test.ts`. |
| Plan and telemetry do not mutate history or require a model key. | `src/cli.ts` | Filesystem and network spies plus real disposable Git journeys in `src/cli.test.ts`. |

## 9. Verification for plan acceptance rows

These are required checks, not recorded passes. Live runs cannot replace a
failed deterministic check.

| PLAN acceptance row | Deterministic proof | Separate live evidence |
| --- | --- | --- |
| S6-A1: Correct findings and coverage | Contract, state, discovery, context, report, handoff, and comment tests. Both deletion anchors and exclusion attacks must pass. | One fixed deletion defect and one intentionally excluded-only review, with report and fixed-SHA citation inspection. |
| S6-A2: Bounded asynchronous snapshots | Proposed batch-reader tests, `src/github.test.ts`, and `bun run verify --area snapshot --area github`. | A hosted fixed-snapshot review records Git version, transport completion, and cleanup. No speedup claim is required. |
| S6-A3: Truthful runtime evidence | Runtime, scripted-provider, and worker-process tests. `bun run scripts/check-request-policy-model.ts` proves serial and concurrent behavior. | `bun run smoke:model` and `bun run smoke:review`, with metering and returned spans inspected. Injected timeout and breaker tests remain labeled deterministic. |
| S6-A4: One schema cutover | Old-version rejection, padded base64 capacity, frame integrity, and product transport tests. `bun test` also passes the existing eval suite. | A hosted canonical comment round-trip under version 4 and a local frame 2 history read. |
| S6-A5: Deterministic plan and telemetry | CLI tests prove zero model calls, no output directory, no history append, deterministic ordering, and date validation. | A local plan without a model key and telemetry over the separately recorded live review. |
| S6-A6: Integrated acceptance | `bun run verify doctor`, `bun run typecheck`, `bun test`, `bun run verify`, and the request-policy model command. | Local live smoke and one hosted review lifecycle, with command results and artifact digests recorded outside the repository. |

Both `.agents/skills/verify-request-policy` and
`.claude/skills/verify-request-policy` receive the same `RequestPolicy.tla`,
`ConcurrentSessions.tla`, configuration, and skill changes.
`scripts/check-request-policy-model.ts` must catch mutations that let 429 trip,
allow two probes, count one failure twice, mix route keys, bypass deadlines,
or let a late non-probe failure evict an active probe. Each breaker mutation
must report its specific violated safety field.
Existing retry and deadline sensitivity checks remain.

### Current acceptance status

C2 implements the caller surface, accepted-output capture and timeout salvage,
the shared route breaker, and current-frame telemetry without another schema
version change. All S6-A1 through S6-A6 acceptance executions passed on
2026-12-12. The [acceptance record](segment-6-acceptance-results.md) separates
eight deterministic gates on product P from local live model/review smoke,
fixed deletion and exclusion, byte-identical zero-model planning, and exact
five-run frame-2 telemetry with independently recomputed usage.

The hosted lifecycle pins product P through workflow W and caller C. It proves
native modern-Git base attributes and NUL framing, successful fixed-repository
cleanup, a canonical version-4 comment, fix closure with the same finding ID,
and unchanged manual dispatch without model work or duplicate publication.
The implementation and evidence await integration review on `feat/segment-6`;
Segment 6 is not merged into `main`. Segment 7 implementation awaits that review.

The original serial retry models retain their complete integer-second bounds.
The added `CircuitBreaker.tla` checks a bounded two-failure prefix, three sessions,
and two routes; real SDK and hook checks separately cover startup, classification,
stream settlement, cancellation, retries, and deadline integration. Both skill
paths expose the same canonical model directory through a relative symlink.

## 10. Rationale, rejected alternatives, and accepted tradeoffs

Separate coverage categories explain whether policy intentionally excluded work
or execution failed to cover it. One omission list cannot establish that fact.
A skipped review reports no work without granting a clean-review result.

The force-review allowlist limits false confidence from noise suppression.
Copying Linguist vendor rules would hide relevant workflows and test fixtures.
Base-only attributes prevent the proposed change from weakening its own review.

Batch I/O reduces subprocess count while preserving object-size admission.
An unbounded `--batch` read would move resource control after allocation.
The older-Git object-ID fallback avoids unsafe path-based framing.

Raw token categories keep billing evidence available without guessing prices.
Accepted output can survive a timeout, but that timeout still prevents a complete
checkpoint. The process-local breaker contains concurrent failures without
adding persistent coordination or changing 429 pacing.

One current schema reduces ambiguity. Older development data remains reproducible
through frozen reports and Git history, not converters. In `src/eval-metrics.ts`,
Segment 6 makes only the mechanical sum over available five-category usage.
The sum keeps existing report fields and returns unavailable when required
categories are missing. It does not redesign metrics or add pricing semantics.
Any affected eval fixtures change mechanically within the same cutover.

SARIF 2.1.0 export and SHA-bound CI display metadata are deferred. This segment
also excludes prompt tuning, routing experiments, and evaluation promotion work.

The Git manual documents batch framing and base-commit attributes at
[git-cat-file](https://git-scm.com/docs/git-cat-file) and
[git-check-attr](https://git-scm.com/docs/git-check-attr).
Implementation verification tests subprocess pipe closure and cancellation
directly against the repository's pinned Bun 1.4.4 runtime.

## 11. Implementation checkpoint order

Each checkpoint begins with its listed before-check and ends with its after-check.
No next checkpoint starts while the preceding checkpoint is red. Proposed test
files become executable evidence when their implementation checkpoint adds them.

| Checkpoint | Change and review argument | Before-check | After-check |
| --- | --- | --- | --- |
| C1: Batch reads, pure rules, and single schema cutover | Add adversarial fixed Git fixtures, replace per-blob subprocess loops with the bounded async batch reader across local and GitHub paths, implement pure coverage precedence, deletion anchors, and canonical identity helpers, and cut over comment, result transport, coverage, five-category usage, read spans, and frame contracts together. Include the mechanical eval sum and reserve final salvage and breaker diagnostic variants in current contracts. | `bun run verify doctor`, `bun run typecheck`, and `bun test`. | `bun run typecheck`, full `bun test` (including proposed `src/git-blobs.test.ts`, proposed `src/coverage.test.ts`, `src/context.test.ts`, `src/contracts.test.ts`, `src/state.test.ts`, `src/discovery.test.ts`, `src/github.test.ts`, `src/handoff.test.ts`, `src/comment.test.ts`, `src/local-store.test.ts`, and `src/eval-metrics.test.ts`), and `bun run verify --area snapshot --area github`. Old versions fail closed and active producers emit the final contracts. |
| C2: Salvage, shared breaker, CLI surface, and acceptance | Implement deadline salvage and the shared process-local breaker using C1 contracts, update both formal-model directories, expose zero-model `--plan` and read-only `history telemetry`, align documentation, and record deterministic and live acceptance separately. | `C1` checks pass and `bun test src/runtime/runtime.test.ts src/runtime/request-policy.test.ts src/cli.test.ts` passes. | `bun test src/runtime/runtime.test.ts src/runtime/scripted-provider.test.ts src/runtime/worker-process.test.ts src/runtime/request-policy.test.ts src/cli.test.ts src/local-store.test.ts`, `bun run scripts/check-request-policy-model.ts`, every command in `S6-A6`, and separate live records for `S6-A1` through `S6-A5`. Segment 7 starts only after review of this evidence. |

Only C1 permits scoped temporary type and fixture failures within its uncommitted
edit. The affected set is product schemas, runtime messages, history,
publication, reports, and mechanically dependent eval fixtures. C1 closes with
`bun run typecheck`, full `bun test`, and `bun run verify --area snapshot --area github`
green. No broken checkpoint is committed or handed off, and no temporary
decoder or dual writer keeps an intermediate tree green. C2 implements salvage,
the shared breaker with both formal-model directories, `--plan`,
`history telemetry`, documentation alignment, and all `S6-A1` through `S6-A6`
acceptance checks without another schema change.
