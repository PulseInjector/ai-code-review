# Development Environment

## Prerequisites

- macOS is the local development platform. The reusable workflow runs on `ubuntu-24.04`.
- Bun `1.4.4` runs TypeScript files directly and installs dependencies from `bun.lock`.
- `@opencode/sdk` and `@opencode/plugin` are pinned to `2.2.7` in `package.json`.
- `javac` and `java` must be available for the Java toolchain check.

The project uses the pinned OpenCode SDK and its embedded host API. A separately installed OpenCode CLI is not required.

Discovery prompts are limited to 65,536 UTF-8 bytes, including specialist instructions. Numbered patches are inlined up to 40,960 bytes, and oversized patches use read pointers. Verification uses a 24,576-byte base prompt and allows at most 262,144 bytes after candidate substitution. Tool reads default to 200 lines and allow up to 250, and grep and glob each allow up to 100 results. Exact repeats can return pointers to prior complete output and still count toward the read allowance.

The review runtime disables model HTTP redirects, optional title generation,
and background compaction. A logical model call can make at most three wire
attempts. Only transient failures can retry. Retries wait 1,000 ms and
2,000 ms, or longer if `Retry-After` requires it. Each wire attempt gets a fresh
60-second deadline bounded by its registered batch, stage, and analysis
deadline. A send needs at least 15,000 ms before that deadline, and retry
admission reserves its backoff plus the same 15,000 ms. A stalled stream has no
separate idle timer between chunks.

One process-local circuit breaker is shared by sessions using the same validated
provider, endpoint, and model. Three transport, timeout, or server failures in
30 seconds open that route for 30 seconds. HTTP 429 retains retry pacing without
counting toward the threshold. At cooldown expiry, one request probes the route.
A probe's body must reach EOF with no failure before the route can close. The
route then closes when the same session starts its next model request or the
session settles successfully. Response headers never close it. Cancellation of
the probe's session, request, or body reopens the route with a fresh cooldown.
Open routes reject sends without consuming a wire attempt. Other CLI processes
start with independent closed breakers.

Budget policy `segment-9-budget-v1` reserves one closing turn per session.

| Phase | Maximum turns | Evidence checkpoint after round | Submission-only turns |
| --- | ---: | ---: | ---: |
| Discovery, including specialist roles | 16 | 3 | 12–15 |
| Verification and recheck | 12 | 3 | 8–11 |
| Trivial discovery | 8 | 2 | 5–7 |

When the phase has less than twice the effective send-admission window left,
the reviewer narrows to the active submission tool early. The session trace
records the reason for narrowing, the first submission round, and rejected
submissions, including malformed arguments. Request telemetry records the
provider's `[DONE]` timestamp and physical stream EOF separately. When the step
limit ends without a valid submission, the session reports
`step-budget-exhausted`. Finished verification batches can still contribute to
a partial result.

Validated structured output is saved at acceptance. A phase timeout can retain
that output for remaining verification or a partial report. The session remains
timed out, unsettled usage remains unknown, and no complete checkpoint advances.
Conflicting output, invalid citations, and content-filter failures cannot salvage.

The runtime blocks standalone `sessions.generate` before it contacts the
provider. Review does not use it, and OpenCode 2.2.7 does not expose a retry
hook for that call. If the prompt response is lost, the worker checks the
original session for the prompt and never resubmits it.

The isolated worker inherits the operator's `HTTP_PROXY`, `HTTPS_PROXY`,
`ALL_PROXY`, and `NO_PROXY` settings, including their lowercase forms. Bun
applies these settings to model HTTP requests. The worker still uses its
own home and configuration directories and does not inherit other ambient
configuration. Proxy values stay in the process environment, outside run
inputs and configuration artifacts.

The redirect restriction applies to model requests. SDK dependency downloads
retain normal redirect handling so the SDK can install its checksum-verified
search binary for `glob` and `grep` in the isolated runtime.

## Install and Check

From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run smoke:sdk
bun run smoke:java
```

`typecheck` runs `tsc --noEmit` and the boundary check. The SDK check starts and closes an embedded host without requesting a model. The Java check compiles and runs a temporary class. Both smoke checks use temporary directories.

## Verification CLI

```sh
bun run verify doctor
bun run verify
bun run verify --area cli --area snapshot
```

`doctor` checks the checkout, locked dependency versions, and local toolchain without starting the SDK. With `--live`, it also checks that the model settings have the expected format. It does not contact the provider.

`verify` runs the deterministic default suite: type checking, all tests, the SDK and Java smoke checks, and the CLI, snapshot, and history journeys. Select one or more groups with `--area <name>`: `cli`, `snapshot`, `runtime`, `github`, `java`, `history`, `eval`, or `orchestration`. The command rejects a repeated area. Selected groups share test files, and each shared file runs once. Some groups add environment checks: `runtime` adds the SDK smoke check, `java` adds the Java toolchain check, `cli` and `snapshot` add their review-command journeys, `history` adds the history journey, and `github` adds the Action composite-equivalent runner. The `eval` and `orchestration` groups run tests only.

`verify --live` makes live model calls and can incur charges:

```sh
bun run verify --live
```

It runs `smoke:model` first and, on success, the three-case `smoke:review` acceptance. A failed smoke check skips acceptance. Live checks are separate from deterministic evidence.

Deterministic checks use disposable repositories and loopback scripted endpoints; the Action runner also uses an offline frozen install. They do not contact a live GitHub or model service.

The command prints an evidence directory containing `summary.json`, command logs, and any generated review reports. Temporary fixture repositories are removed; the evidence remains. A verification command exits `1` if a check fails. See the [project verification skill](.claude/skills/verify-ai-code-review/SKILL.md) for what each journey proves. A relative symlink at `.agents/skills/verify-ai-code-review` keeps the same content discoverable for agents that read `.agents/skills` instead.

## Review budget profiles

The command freezes its budget policy at startup. Stage deadlines are absolute.
Unused time moves to later work without consuming its reservation.

| Work | Preparation | Old rechecks | Discovery | New verification | Finish |
| --- | ---: | ---: | ---: | ---: | ---: |
| New findings only | 60 s | 0 s | 240 s | 270 s | 30 s |
| Old and new findings | 60 s | 180 s | 180 s | 150 s | 30 s |
| Old findings only | 60 s | 510 s | 0 s | 0 s | 30 s |

The old-only profile requires a confirmed checkpoint with the same snapshot and
fingerprint. Every open finding is due. Each independent verification session has
at most four items and 90 seconds. A batch starts only with at least 30 seconds
left in its active stage. Unstarted or incomplete rechecks retain their prior
evidence and record an explicit unknown result. They cannot advance a checkpoint.

Publication has a separate 120-second deadline. GitHub requests have at most
20 seconds. Publication operations stop at second 110 and reserve the final
10 seconds for evidence. The hosted review job allows 15 minutes and the publish
job allows four minutes, including setup and artifact transfer.

## Model Connection

Copy `.env.example` to `.env.local` and set the three required fields:

| Field | Value |
| --- | --- |
| `REVIEW_MODEL_BASE_URL` | Base URL of the model endpoint. |
| `REVIEW_MODEL_ID` | Model ID exposed by that endpoint. |
| `REVIEW_MODEL_API_KEY` | Nonempty API key. The runtime rejects an empty value. |

`REVIEW_MODEL_PROVIDER_ID` optionally names the local provider in the SDK session. Omitted, empty, or whitespace-only values default to `openai-compatible`. Missing model settings name the rejected fields and point to `.env.example` and `bun run verify doctor --live`, without echoing values. Unchanged or fully omitted diffs skip model configuration and model calls.

`REVIEW_VERIFICATION_MODEL_ID` optionally selects a second model for verification
and old-finding rechecks. It shares the primary provider, endpoint, and API key.
Unset or empty uses the primary model for every phase. Separate provider, endpoint,
and credential overrides are rejected. Both configured IDs must be enabled in the
isolated host. `sessions.json` and `usage.json` retain each phase's model and usage.

Usage keeps five nullable categories: `uncachedInput`, `cacheRead`, `cacheWrite`, `visibleOutput`, and `reasoningOutput`. Missing provider fields remain null. Aggregates retain known subtotals and missing-category counts. Model comparison adds all five categories only when every required category is available. Missing dated prices still mean tokens-only reporting.

`.env.local` is ignored by Git. To make a live model request, run:

```sh
bun run smoke:model
```

`bun run smoke:review` runs three full live reviews against the Java defect, guarded, and incomplete-material cases. The incomplete case makes the supporting caller exceed the snapshot limit. Successful and failed run artifacts remain under the printed temporary directory for inspection. To keep a run permanently on disk, place it under `~/.local/share/ai-code-review/runs/<date>-<case>/` (for example `~/.local/share/ai-code-review/runs/20261120-defect/`). That user-local directory sits outside any target repository, so SDK tools cannot load ambient `AGENTS.md` instructions. Local `review` runs also append durable JSONL history under this directory by default; see [Local durable history](#local-durable-history).

The model smoke check creates an SDK session using the configured provider and model, waits for an assistant reply, and closes the host. It runs in an isolated child process so it does not read the host's existing OpenCode configuration. The check uses the OpenAI-compatible provider adapter, so the endpoint must support that protocol. Other provider protocols are outside this check's current support.

## Local Review Preparation

The `review` command prepares fixed Git material, runs discovery and independent verification, then writes a JSON result, Markdown report, coverage, phase outputs, tool trace, timing, and usage to the requested new run directory:

```sh
bun run review -- --base <revision>
bun run review -- --repo /path/to/repo --base <revision> --head <revision> --out /path/to/new-run-directory
```

`--repo` defaults to the current directory, and `--head` defaults to `HEAD`. `--base` is required. Omitted `--out` allocates a new private path under `<history-root>/runs/<YYYYMMDDTHHMMSSZ>-<shortRunId>`. The managed parent uses `0700`, rejects symlinks, and stays outside Git checkouts. An explicit output path keeps the existing new-directory and parent-directory requirements.

The output directory must be new, with an existing parent outside the target repository. The command resolves both revisions and their merge base to commit SHAs, writes `manifest.json`, and places text snapshots and numbered per-change patches under `material/`. The JSON result records verified issues, coverage, stage errors, usage, duration, and configuration and prompt hashes. `report.md` summarizes findings with fixed-snapshot code evidence. `manifest.json` records every tracked file, rename and deletion status, included paths, policy exclusions, incomplete paths and reasons, and the preparation status. The limits in `review.config.json` are 50 changed text files, 256 KiB of patches, and 32 MiB of snapshot text. Policy exclusions and exhausted limits have separate records. Exclusions alone permit completion. Unavailable changed material or a size-limited supporting file makes preparation `partial`. Base `review.config.json` can declare a `migrationRoots` array of relative paths; those roots override noise rules. Head edits cannot change these roots.

PR reviews also record the selected discovery range, review fingerprint (version 4), fallback conditions, and the source SHA for each patch. The fingerprint covers product source, SDK, provider, the normalized credential-free endpoint, model ID, prompt templates, the base `REVIEW.md` digest, effective limits, and a versioned budget policy. Incremental discovery requires a complete checkpoint with matching base, merge base, and fingerprint. Its head must be available and an ancestor of the frozen head. Otherwise, discovery uses the full merge-base range. Required finding paths are included from the current head within the snapshot limit. A missing required file makes preparation partial.

The source checkout is never used as the material directory. `REVIEW.md`, when present, is read from the fixed base commit as an explicitly sourced instruction in the manifest. Target `AGENTS.md`, runtime configuration directories, secrets, binary files, and symbolic links are not copied into searchable material.

The 600-second budget covers preparation, worker initialization, old-finding rechecks, discovery, candidate verification, cleanup, and reporting. Analysis stops at second 570. Worker cleanup ends by second 590, leaving the final 10 seconds for parent evidence writes. Git commands share the remaining deadline; the parent interrupts the worker before its deadline and kills its process group if needed. Credential files and the worker's temporary HOME are removed when it exits.

The command writes one JSON summary to stdout and a compact summary with the status, finding count, and report path to stderr. Partial, skipped, and failed runs also print a reason. Exit code `0` means `complete`, `partial`, or `skipped`; findings do not make this advisory tool fail. Exit code `1` means a failed review or invalid command. Inspect `result.status` and coverage before interpreting zero findings. With no changed files it skips model calls. If every changed path is intentionally excluded and no rechecks are due, it reports `skipped` with reason `all-paths-excluded`. Missing or limited material reports `partial` without starting a model when nothing can be admitted. Invalid input or snapshot preparation fails before a run directory is published; errors after preparation retain a failure report and available replay records.

Run artifacts include:

| File | Contents |
| --- | --- |
| `result.json`, `report.md` | Final status, at most five verified issues, code evidence, coverage, duration, usage, and version hashes. |
| `manifest.json`, `input.json`, `material/` | Fixed commits, input inventory, inclusion/omission reasons, text snapshots, and patches. |
| `configuration.json`, `prompts.json`, `versions.json` | Non-secret model/settings, rendered discovery prompt and verification template, and source/config/prompt hashes. The verification template's marker is replaced with the discovery session's validated canonical JSON. |
| `candidates.json`, `verifications.json`, `sessions.json` | Structured decisions, canonical phase JSON, and bounded accepted/rejected tool submissions with errors and explicit diagnostic truncation. |
| `coverage.json`, `tool-trace.json`, `timing.json`, `usage.json`, `cleanup.json` | Unfinished work, tool reads and pending pages, phase timing, settled or unknown token usage, and host shutdown. |

### Plan without model work

```sh
bun run review -- --plan --base main
bun run src/cli.ts review --plan --repository owner/repo --pr 17
```

Planning resolves fixed SHAs and applies the same path, patch, and context limits
as review. It emits one deterministic JSON object with canonical array ordering,
coverage decisions, matched force and noise rules, budget counts, policy
diagnostics, and validated secret-free model routes. There is no UUID or
timestamp. Missing route fields appear as `unconfigured`, and model API keys are
never required. Invalid supplied fields fail without echoing values. `--out` is
invalid with `--plan`, and planning creates no run directory or journal. PR
planning requires read access and removes its disposable fixed repository on
success or failure. PR planning skips fork, closed, and draft PRs before it
fetches repository material. For an eligible PR, planning classifies the full
fixed snapshot without incremental checkpoints or due rechecks. Classification,
including skip or incomplete material, exits `0`; input and transport errors
exit `1`.

### Pin service context

Commit `.review/service-context.json` to the target base branch to supply
cross-service contracts and call edges to local and PR reviews. The packer
works offline. Each source points to a regular file in a local Git repository
at a full commit SHA. A spec's `repo` paths are relative to the spec file
when they are not absolute.

```json
{
  "schemaVersion": 1,
  "service": "billing",
  "sources": [
    {
      "sourceId": "orders-api",
      "service": "orders",
      "repository": "example/orders",
      "repo": "../orders",
      "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "path": "api/orders.yaml"
    }
  ],
  "contracts": [{ "id": "orders-response", "sourceId": "orders-api", "startLine": 1, "endLine": 8 }],
  "edges": [{ "id": "billing-orders", "from": "billing", "to": "orders", "sourceId": "orders-api", "startLine": 1, "endLine": 8 }]
}
```

```sh
mkdir -p .review
bun run context:pack --spec service-context-spec.json --out .review/service-context.json
bun run context:pack --spec service-context-spec.json --check .review/service-context.json
```

The packer writes canonical bytes for up to 32 sources, 32 KiB per UTF-8
source, and 128 combined contracts and edges. The complete bundle is limited
to 256 KiB. Line ranges are inclusive and start at 1. `--check` exits `1`
if the file differs from freshly packed bytes.

Review preparation uses the selected base commit as the trust root. A malformed
base bundle stops preparation. A head change to the bundle is excluded from
review material. A changed base bundle invalidates the earlier checkpoint.
Planning reports the bundle digest and source count. The worker reads the
pinned files under `material/contracts/` and cites them alongside local code.
The publisher verifies the cited line digests against the same base commit.
Shared handoffs carry citation digests, and shared replay exports omit the
contract directory and model artifacts that may quote it. Comment state keeps
the bundle digest and source IDs for retained findings. If that bundle changes
or disappears, a recheck can close an affected finding only with current local
evidence that independently proves the integration code was removed.

### Trace a failed or partial review

Keep the run directory; do not rerun into the same output path. Start with `result.json` and check `status`, `stageErrors`, and `coverage`. Exit code `0` covers `partial` and `skipped` too, so it does not prove a complete review.

1. Read `manifest.json` and `coverage.json` for fixed commits, included files, `excludedPaths`, `incompletePaths`, and coverage limits.
2. Read `candidates.json` and `verifications.json` for discovered findings and their verification decisions.
3. Read `sessions.json` and `tool-trace.json` for model sessions, tool reads, and submitted results.
4. Read `timing.json`, `usage.json`, and `cleanup.json` for the deadline, settled usage, and worker shutdown.
5. Compare `versions.json` hashes before comparing two runs.

`report.md` is the readable result, and `material/` holds the fixed snapshot and patches. A missing file, an omitted file, an unverified candidate, and a failed phase are different conditions; a report with no findings does not prove a complete review. For a verifier failure, keep the verifier's `summary.json` and the command's `.stdout.txt` and `.stderr.txt` files.

## Local durable history

Local reviews commit their result, candidates, verification decisions, version
hashes, configuration, timing, and usage to private JSONL journals. The default
root is `$XDG_DATA_HOME/ai-code-review/`, or
`~/.local/share/ai-code-review/` when `XDG_DATA_HOME` is unset.
`REVIEW_HISTORY_DIRECTORY` selects an absolute alternative. The root must be
outside Git checkouts, contain no symlink components, and have private `0700`
permissions if it already exists. The command creates missing managed
directories with `0700` and journal files with `0600`. An existing public
directory is rejected; the command never changes its permissions automatically.

```sh
bun run history -- --limit 20
bun run history -- --run <run-uuid>
bun run history -- telemetry --since 2026-12-01
bun run history -- prune
bun run history -- prune --older-than 90d --max-size 200MB --keep-min 20 --apply
```

Telemetry reads current frame version 4 without repair or pruning. JSON is the
default; `--format text` selects text. `--since` accepts an ISO calendar date
(inclusive midnight UTC) or a timestamp with an explicit offset. The summary
groups terminal states, exclusion and incomplete reasons, known token subtotals
and missing-category counts, unknown usage sessions, observed steps, returned
line spans, salvaged sessions, and breaker events. It retains evidence cap flags
and estimates no prices. An absent store exits `0` with an empty summary and
creates no files. Invalid dates, corrupt or conflicting frames, and unsupported
versions exit `1`. Incomplete tails remain diagnostics and cannot establish
completed runs.

`history prune` previews deletions by default. It deletes eligible whole review
shards only when `--apply` is present, preserving the newest `keep-min` sealed
shards and recent active writers. Current evaluation journals live under
`journals/eval-v4/`. Acceptance exposure reservations retain their existing
location and digests.
History survives deletion of a review's output directory. A successful review
whose history cannot be committed exits `1` and reports `history.kind: failed`.

## Fixed evaluations

```sh
bun run eval -- --suite dev --config evals/configs/baseline.json --out /tmp/eval-new
bun run eval -- --suite dev --case dev-null:defect --config evals/configs/baseline.json --out /tmp/eval-null
bun run eval -- --suite dev --config evals/configs/control-a-paired.json --out /tmp/eval-paired-new
bun run eval -- --suite dev --config evals/configs/control-a-full-flow.json --out /tmp/eval-full-new
bun run eval -- --suite dev --config evals/configs/control-b.json --out /tmp/eval-control-b-new
bun run eval -- preflight --suite dev --config evals/configs/baseline.json --out /tmp/eval-new
bun run eval -- pending --batch <batch-uuid>
bun run eval -- adjudicate --batch <batch-uuid> --input /tmp/decisions.json
bun run eval -- report --batch <batch-uuid> --out /tmp/eval-report-new
bun run eval -- compare --baseline <batch-uuid> --candidate <batch-uuid> --out /tmp/eval-compare-new
bun run eval -- import --source swr-bench --input <descriptor.json> --out <snapshot-directory>
bun run eval -- import --source aacr-bench-v2 --input <descriptor.json> --out <snapshot-directory>
bun run eval -- external --snapshot <snapshot>/manifest.json --config evals/configs/external-proxy.json --out <pilot-directory> --limit 1
```

`baseline.json` is the standard three-repeat config. `standard-five-repeats.json`
is the five-repeat variant for model or prompt comparisons.

External import accepts schema v2 descriptors. An official descriptor uses
`kind: "official"`, a complete pinned upstream dataset and LICENSE, explicit
`selectedCaseIds`, and reviewed source pairs. The compiled evaluator pins both
dataset bytes and source receipts. A subset dataset or caller checksum cannot
establish official provenance. Synthetic fixtures use `kind: "local-unverified"`
and the `external-local:*` suite namespace. They cannot enter comparisons.
The importer rejects version 1 external inputs.

Each source pair declares an authenticated original merge base and either an
`ancestral` topology with before/after archives or a `diverged` topology with
base/merge-base/head archives. Reconstruction keeps base instruction and
attribute authority while reviewing the exact merge-base-to-head PR diff.
Untrusted Git metadata is never opened. Missing authenticated source remains
an explicit failed slot. The limits are 128 MiB of dataset bytes; 32 MiB
compressed and 128 MiB expanded per archive; 512 MiB of unique archives in
total; 2 MiB per regular file; 10,000 archive entries; and 1,000 selected cases.
Recorded smaller limits remain binding when reading and preparing snapshots.

External configs preregister the route, product, prompts, and verified product
path. `evals/configs/external-proxy.json` scores `requiredCapabilities:
["discovery"]`, uses one repeat, and requires complete root mapping for curated
pilots. The ordinary review path still performs independent verification.
`--limit <1..N>` defaults to one and accepts canonical positive decimal integers
up to the selected snapshot population and recorded case limit. It is mutually
exclusive with `--case`. Imports make no model calls.

External journals confirm a bounded header/chunk/commit replay bundle before
batch execution. Each event is at most 1 MiB. The bundle contains selected
case projections, provenance commitments, frozen limits and mapping policy;
it contains no source archive paths or bytes, raw annotations, or license text.
Canonical exports are `batch.json`, `cases.jsonl`, `judgements.jsonl`,
`metrics.json`, and `summary.md`. Internal reports include `diagnostics.json`.
External exports also include
`normalized-cases.jsonl`, `external-snapshot.json`, and
`external-diagnostics.json`. External `judgements.jsonl` is empty. Execution
outputs live under `execution/`. Runs read their committed journal and use the
same pure export renderer as `eval report`, so replay works after imported and
original run directories are removed. Missing or failed slots return exit 1
and remain in denominators. Locator evidence cannot produce confirmed promotion.

`eval preflight` validates store admission, output availability, configuration,
catalog selection, model settings, and dated price coverage without creating
files or calling a model. It accepts the same suite, config, output, family,
and case options as a run. Acceptance preflight never opens truth labels or
records `acceptance-observed`. Missing prices are reported as tokens-only.
`eval pending` lists unadjudicated or conflicting claims with exact observation
digests and current judgement tip IDs for manual adjudication. Explicit
undecidable judgements are listed separately in metrics, not as pending claims.

Control B freezes monolithic, forced-specialists, and tiered-specialists arms
under identical model routes and budgets. Configurations preregister the primary
quality endpoint, exact margins, material savings, latency tails, resampling
seed, and statistical scope. Monolithic remains the product default until the
evidence passes. Metrics v4 reports the four quality axes, the Claim Ledger,
and End-to-End and Per-Protocol results. Config version 3, batch version 6,
observation version 4, price version 2, catalog version 3, and truth version 3
reject earlier formats. Comparison reports use `comparisonSchemaVersion: 1`.

`evals/registry.json` freezes evaluation sources and allowed treatment variants.
Before an experiment, run `bun run scripts/freeze-eval-registry.ts`, review its
variant list, and commit the registry. The script includes the current
secret-free environment route when model settings are present. Register other
planned prompt, product, or route variants before running either treatment.
Preflight reports unregistered variants. Those observations remain diagnostic;
comparison rejects their promotion attribution. Refreshing a registry after
observing results does not establish preregistration.

Comparison accepts sealed journal inputs and recomputes metrics. A multi-arm
batch requires both `--baseline-arm <arm>` and `--candidate-arm <arm>` as
applicable. It never pools arms for promotion. Its verdict is `promote`,
`keep-baseline`, `inconclusive`, `not-comparable`, or `reproducibility-check`.
Zero changed treatment factors produce a reproducibility check. A promotion is
at most provisional for a small development suite or previously observed truth.
Confirmed promotion requires at least 20 new blind families, registered clustered
inference, exact sign-flip counting within its computation bound, and a passing
pre-run MDE check. Preflight computes MDE from registered pilot effects before
model output exists.

Price version 2 binds provider, model, endpoint, effective date, and billing
basis. Five integer micro-USD rates per million tokens price the five token
categories separately. Money totals retain exact rational micro-USD values.
Missing counts or prices disable cost claims while quality-only comparison
remains possible. Physical runs shared by paired arms are charged once.

Batch directories must be new and outside Git checkouts. Do not collect live
evaluation batches from a dirty worktree. Configurations freeze
the experiment, 1 to 20 repeats per case, and promotion rules. Single-repeat
external pilots are valid; fixed-corpus comparisons require at least three
repeats, and `pass^k` reports insufficient repeats when `K < k`. Before
model work, the controller commits the schedule, truth digest, product and
prompt digests, model identity, dirty-worktree flag, and dated prices. Failed,
budget-truncated, and unfinished slots retain their known-defect denominators.
Acceptance observation is recorded before its labels are opened, after local
config, catalog, environment, registry, prices, output, and fixture validation.
A failed local preflight consumes no holdout exposure. For a sequential
baseline/candidate comparison, reserve slots before opening labels:

```sh
bun run eval -- reserve --suite acceptance --config <path> --slots 2
bun run eval -- --suite acceptance --config <path> --out <baseline-dir> --reservation <reservationId>
bun run eval -- --suite acceptance --config <path> --out <candidate-dir> --reservation <reservationId>
bun run eval -- pending --batch <uuid> --blind
```

Reservations bind truth, config, and registry digests. The default is two slots;
1 to 8 slots are allowed. Exclusive, no-follow, fsynced private files under
`<history-root>/acceptance-reservations/<truthDigest>/` arbitrate reservation and
slot claims. Sequential claims share one exposure receipt and first-observation
status. Unreserved concurrent runs can award first-observation to at most one
run. Claimed slots survive crashes and cannot be reused. Existing observed
acceptance truth cannot become unseen through a reservation. Blind pending
packets omit arm labels.

Decisions are an array of immutable judgements. Each includes `judgementId`,
`batchId`, `observationId`, `observationDigest`, `candidateId`, `predecessors`,
`decision` (`tp`, `fp`, or `undecidable`), `rootId`, `knownInFrozenTruth`,
`actor`, `reason`, and `at`. Only `tp` binds a root. Concurrent unmerged tips
produce explicit pending evidence until a merge judgement names all tips. Reports and comparisons
recompute from pinned journals after batch output deletion. Missing sourced
prices produce unavailable cost.

Paired Control A executes one verified run for each case and repeat. Arm A
projects its validated discovery candidates through the same deduplication and
five-issue cap; Arm B uses independent verification. Candidate digests and
physical run IDs are equal within each pair. The report bills shared physical
usage once and gives each arm its logical usage separately. Full-flow Control A
executes both arms independently, alternating their order on successive
repeats. Arm A stops after discovery at the same discovery deadline as a
production review. It creates an observation, never a
production review result or handoff. `arm-a-unsplit` is unsupported.

Fixed prior findings and later-snapshot judgments live in
`evals/follow-ups.json`, outside model material. Standard evaluation and Control B execute each blind follow-up in a separate
`eval-recheck-observation` engine call, with one prior, the defect-to-persist or
defect-to-fix range, no discovery, and the old-only deadline profile. Ordinary
discovery and verification receive zero retained findings and use new-only
budgets. Both arms of Control A omit rechecks so verification policy is their
single treatment factor. Recheck receipts retain their own usage, duration,
status, and evidence; cost includes those physical runs while ordinary review
latency and session work remain separate. An unknown or failed recheck remains
a denominator miss even when ordinary discovery completed.

Persist snapshots append a harmless unrelated comment on top of the defect.
All eight have distinct later SHAs and still fail their Java behavioral oracle.
Prior IDs depend only on prior-visible fields. The current development truth
also includes the independently proven overflow defect on `dev-computed:fix`.

Batch version 6 stores case definitions once in `cases`. Schedule slots retain
only observation ID, case ID, repeat, arm, and tasks. Preflight sizes the projected
frame with 4096 bytes reserved for its envelope before the unchanged 4 MiB
frame limit. Core contracts carry leakage groups, unresolved root locations,
strict and tolerant dispositions, separate mapping coverage, and nullable proxy
metrics. Proxy End-to-End retains unresolved roots and failed slots;
Per-Protocol uses completed attempts and resolved locations only. Execution
coverage and mapping coverage have independent preregistered thresholds.

`metrics.json` is validated by `evaluationMetricsExportSchema`, including arm
reports and Control B comparisons. Run, adjudication, and replay use one renderer
for the exported files. The registry commits config digests and hashes eval
source, fixture sources, development labels, configs, catalog, dependencies, and
lockfile. Tests, dated prices, and acceptance label contents are excluded.
`freeze-eval-registry.ts` replaces stale variants; `--append` explicitly preserves
them. Per-run version evidence must match the frozen product and prompt digests.

Bootstrap draws use a mixed deterministic generator and unbiased bounded
integers. Family resampling keeps paired leakage groups intact and gives each
cluster draw unique case IDs. Latency uses matched case/repeat ratios; projected
paired Arm A timings cannot establish efficiency superiority. Confirmed quality
promotion additionally requires a common non-null exposure receipt, at least 20
distinct leakage groups without repeated snapshots across groups, exact primary
endpoint sign flips, and a sufficient pilot with positive variance. Efficiency
alone remains provisional.

## Pull request review

Use the PR form to capture the current API snapshot and run the same local reviewer:

```sh
bun run src/cli.ts review --repository PulseInjector/java-review --pr 17 --config review.config.json --out /path/to/new-run-directory
```

`--config` defaults to `review.config.json` in the captured base commit. GitHub reads require `GITHUB_TOKEN`. Analysis also uses the three required `REVIEW_MODEL_*` settings described above.

The new output directory contains `handoff/` with exactly `review-result.json` and `run-manifest.json`. It also contains `replay/` and an allowlisted `replay-export/`. The replay export is capped at 64 MiB. If the cap omits files, `replay/artifact-omissions.json` records the omitted bytes and the JSON summary sets `replayIncomplete` to `true`.

The publish form consumes the handoff from the same active Actions run and attempt:

```sh
bun run src/cli.ts publish --repository PulseInjector/java-review --pr 17 --package /tmp/review-handoff --review-job-result failure
```

`--review-job-result` accepts `success`, `failure`, `cancelled`, or `skipped`. Publication requires the fixed Action commit and installed product directory. The package cannot supply product identity. A local PR review can produce a handoff but cannot publish it.

The publisher validates the package, selects the lowest-ID owned bot comment, and checks the current PR before each report write. A lost create response triggers complete comment scans without another create in that invocation. A changed PR after a confirmed write gets a stale annotation that retains the covered commits. A failed freshness check gets an unconfirmed warning when the comment API remains available.

The command prints one JSON summary with the publication result, comment ID, evidence directory, and exit code. `publish-result.json` records the checks, intended body digests, write intents, and failures. Actions runs place it in `publish-evidence` under the attempt's runner temporary directory. Missing artifacts, rejected packages, failed reviews, and failed publication exit `1`. Stale results and already published results exit `0`. Failure and skip notes retain the last usable report in a separate section.

Ordinary PR comments can contain one feedback command. The supported commands are
`false-positive`, `expected`, `accept-risk`, `defer`, `reopen`, and
`duplicate-of <TARGET_ID>`, each with the full finding ID and one reason of 1 to
240 Unicode code points on the same line. The next admitted automatic or active
review processes feedback. An exact `/ai-review` or `/ai-review run` comment
starts an active review.
Finding disposition comments apply during the next review. The actor must have effective write or admin permission, verified against
the returned GitHub user ID. A failed comment or permission read stops analysis
and preserves the prior comment. Known malformed or unauthorized commands are
reported without blocking unrelated work.

Human closure leaves the code assessment unchanged. Deferred findings remain due.
Closed findings leave routine rechecks. Discovery still matches new candidates
against all retained records. A code-fixed recurrence requires independent
verification before the original ID reopens. Reports include active and closed
counts, due and conclusive IDs, rejected feedback, and evidence snapshot SHAs.

The deployed form of these commands is in [GitHub Action and reusable workflow](#github-action-and-reusable-workflow).

## GitHub Action and reusable workflow

The root `action.yml` is a composite Action. It accepts `mode` (`review` or `publish`), `config`, `pr`, `verification-model-id`, `automatic-follow-up-limit`, and `model-api-key`. It installs Bun `1.4.4`, runs `bun install --frozen-lockfile --ignore-scripts` in the product directory, and runs `src/action-entry.ts`. The review mode receives the model key. The publish mode does not. The Action outputs `admission`, `guard-reason`, `guard-used`, `guard-limit`, `status`, `run-directory`, `handoff-directory`, `handoff-artifact`, `replay-artifact`, and `comment-id`.

`.github/workflows/review.yml` is a `workflow_call` workflow. It accepts `pr`, `config`, `model-provider-id`, `model-base-url`, `model-id`, `verification-model-id`, and `automatic-follow-up-limit`, plus the `model-api-key` secret. `model-provider-id` is optional and defaults to `openai-compatible`. The workflow sets `permissions: {}`. The review job has `contents: read`, `pull-requests: read`, and `actions: read`. The publish job has `contents: read`, `pull-requests: write`, and `actions: read`. Only the review job receives the model secret.

The workflow uses one concurrency group for the product, a repository, and a pull request, with `cancel-in-progress: false`. The review job uploads the handoff and replay artifacts with names that include the run ID and attempt, and keeps them for seven days. It uploads them even when the job fails. The publish job downloads only the current run's handoff and writes the summary comment. Actions artifacts are short-lived transport and diagnostic records only; they are never read back to reconstruct PR state after expiration. Durable PR-scoped state lives in the canonical PR comment (no database server is used in v1), while durable local run and evaluation history lives under the user-local data directory as append-only JSONL; see [Local durable history](#local-durable-history).

Callers pin the reusable workflow to a full commit SHA. The workflow pins the product Action to a full commit SHA in both jobs. The default caller uses `opened`, `reopened`, and `ready_for_review`, column-zero in-PR `/ai-review` or `/ai-review run` comments with optional trailing whitespace, and `workflow_dispatch`. Comment triggers require a non-bot actor with verified write or admin permission. Add `synchronize` to opt into push follow-ups. `automatic-follow-up-limit` defaults to `2` (range `0..20`) and allows the initial automatic run plus that many unconverged follow-ups. Excess synchronize runs stop before Git fetch or model calls and skip publication with zero comment writes. Manual dispatch and active comments bypass this pause. Complete reports with no open findings reset the counter. `renderCallerWorkflow` in `scripts/workflows.ts` generates `examples/caller.yml` from a workflow commit. Regenerate the example when the workflow commit changes.

The workflow is the only comment writer for a repository and a pull request. A caller that runs another publisher outside the workflow breaks that guarantee. The publish command refuses local writes.

A single damaged owned comment can be rebuilt only from its exact captured receipt. Unsupported versions, foreign identities, ambiguous ownership, and unavailable listings reject writes. Rebuilding starts a new finding generation and reports that previous IDs and decisions are unavailable. The publisher enforces 40,000 Unicode code points and 60,000 UTF-8 bytes across the whole comment. Capacity failures preserve the last confirmed body and appear in publication evidence and the Actions summary. Closed evidence details compact after 30 UTC days while retaining identities, closure sources, matching information, and reopen commands. If a create response is lost, the publisher reads the comment list up to three times and never creates a second comment in the same invocation. A later run or a manual rerun updates the original comment. The comment carries a bounded summary and schema version 5 state encoded as canonical padded standard base64. Current handoff schemas are review-result v5 and run-manifest v6. Local history uses frame version 4.

A base branch update does not necessarily trigger the product event. Rerun the caller workflow manually with the pull request number after a base change.

Action preflight failures leave admission undecided, emit a redacted error annotation and step summary, and allow the publish job to report the missing handoff. Legitimately ignored or paused events skip publication. Open findings include a copyable single-line disposition command; closed findings retain their reopen command.

## External and paired evaluation

An authenticated external corpus uses one manifest per upstream dataset. The
importer checks the complete dataset against its pinned digest. The offline
corpus check reconstructs the 8 SWR-Bench and 7 AACR-Bench cases from their
local archives and requires complete locator mapping. The external runner
defaults to one case and accepts an explicit limit or case ID.

```sh
bun run eval -- validate-corpus --swr /path/to/swr/manifest.json --aacr /path/to/aacr/manifest.json
bun run eval -- external --snapshot /path/to/swr/manifest.json --config evals/configs/external-proxy.json --out /path/to/new-run --limit 8
```

Evaluation diagnostics can be replayed from journal observations. The external
report includes discovery submissions, strict completion, simulated publication
admission, and locator metrics. Each scheduled observation contributes to the
denominator. The simulation applies the citation-source and coverage limits.

Freeze a service-context manifest against a registered configuration and model
route before running it. Each split schedules 48 physical runs for 12 snapshots.
The runner alternates arm order and checks that both arms use identical target
diffs, model routing, prompt templates, and budget policy. Arm B receives a
fixed sibling bundle. Paired manifests and execution rows use version 2;
paired reports use version 3 and record `scoringMode` (`regex` or
`adjudicated`) plus `adjudicationDigest`. The budget digest binds the step
policy, read limits, and effective snapshot limits. Replay recomputes scores
from the bounded execution rows and frozen version 4 service truths. Passing
`--adjudications` binds blinded causal judgements to sealed `(outcomeDigest,
candidateId)` pairs while still enforcing target defect-line overlap and
decisive sibling contract-line overlap. A dual-source keep requires one
displayed finding anchored on the defect lines, with both its citation and
verification evidence overlapping the decisive sibling contract lines.
External-corpus diagnostics use version 3.

Holdout exposure follows the fixture lineage across scoring edits and provider
changes. The runner claims first-observation exposure after a model response.
Terminal auth or quota failures halt further calls and keep all 48 slots in the
report. When the first slot fails before any model response, an unreserved
holdout records zero-response unburned exposure.

```sh
bun run scripts/freeze-eval-registry.ts
bun run eval -- freeze-service-context --split holdout --config evals/configs/external-proxy.json --out /path/to/paired.json
bun run eval -- service-context --manifest /path/to/paired.json --out /path/to/new-paired-run
bun run eval -- service-context --manifest /path/to/paired.json --log /path/to/new-paired-run/runs.jsonl [--adjudications /path/to/paired-adjudications.json]
```
