# Segment 4: Local JSONL history, orchestration, and eval-driven tuning

This document defines the Segment 4 architecture, caller contracts, data schemas,
failure and recovery rules, security invariants, design rationale,
pre-implementation prototype findings, and implementation checkpoints for
`ai-code-review`.

Segment 4 delivers durable user-local append-only JSONL history outside all Git
checkouts (physically separated into retention-managed `journals/review/` and
pinned `journals/eval/<batchId>/` directories with `history prune`), a
24-snapshot Java evaluation suite (`dev` + independent `acceptance`) with strict
label separation and pure hand-recomputable metrics, controlled verification
(Control A) and discovery-orchestration (Control B) experiments on the real
review pipeline, tiered discovery/verification model routing, evidence-backed
single-factor prompt tuning, a calmer default PR trigger profile (open/ready
automatic review + in-PR `/ai-review` active trigger + `workflow_dispatch`),
and an opt-in `synchronize` churn guardrail backed directly by `CommentState`
(`schemaVersion: 3`).

Consistent with [PLAN.md](../PLAN.md#foundational-architecture), Segment 4 adds
no standalone backend, no SQLite or database server, no automatic code fixes,
no generated target tests, no fork-PR execution, no merge gate, no multi-write
comment mechanics, and no automatic background GC or monthly shard compaction.

---

## 1. Inherited baseline and proposed change

### 1.1 Inherited baseline (`feat/segment-3`, commit `8cc0997`)

- **Review pipeline (`src/cli.ts`, `src/review.ts`, `src/context.ts`, `src/discovery.ts`, `src/phase-validation.ts`, `src/report.ts`):**
  `runReview` prepares immutable Git material under `<out>/material/{merge-base,head,patches}` outside target checkouts, selects a budget profile (`new-only`, `mixed`, `old-only`) under `segment-3-budget-v1` (600 s total; 60 s prepare-init; 30 s finish; 10 s kill reserve), invokes one isolated child worker (`src/runtime/worker-process.ts`), re-validates citations in the parent (`src/phase-validation.ts`), deduplicates kept findings and caps published issues at 5 (`src/contracts.ts:deriveKeepPublication`), and writes replay files into `<out>`. `runReview` is shared by both local CLI invocations and `src/pr-review.ts:491`.
- **Isolated OpenCode v2.2.7 worker (`src/runtime/`):**
  `worker-process.ts` spawns `worker.ts` in an isolated process group with clean `HOME`/`XDG_*`/`TMPDIR`, `OPENAI_API_KEY`, and operator proxy variables (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`, both cases, added in `0e51192`). `modelTransportFetch` (`src/runtime/request-policy.ts`) blocks 3xx redirects on model requests carrying `x-ai-review-request-deadline` while allowing redirects for SDK dependency fetches (`80278fa`). `opencode-v227.ts` registers a single provider and single model ID, runs sessions sequentially (`recheck-*` → `discover` → `verify-*` → remaining `recheck-*`), and uses a single mutable `phaseState` closure, a single `submission` scalar, and one shared `controller` aborted by both `discoveryDeadline` (`SIGUSR2`) and global read-budget exhaustion (`onExhausted`).
- **PR state, handoff, and publication (`src/state.ts`, `src/pr-contracts.ts`, `src/handoff.ts`, `src/comment.ts`, `src/publish.ts`, `.github/workflows/review.yml`):**
  Segment 3 completes the PR-comment state machine (`schemaVersion: 2`, strict `z.strictObject`, base64url canonical JSON, 16 KiB state / 32 KiB visible / 60 KiB total caps). `reviewFingerprintInputSchema` (`src/scope.ts`) hashes `productSourceDigest`, SDK version, single provider/endpoint/model, prompt digests, base rules digest, limits, and budget policy. A fingerprint mismatch triggers full-range discovery while retaining finding IDs and manual decisions. The reusable workflow separates read-only `review` (`contents: read`, `pull-requests: read`, `actions: read`, holds `model-api-key`) from write-capable `publish` (`pull-requests: write`, holds no model secret).
- **Fixtures and labels:**
  `fixtures/java-review/` (1 family, 3 changes, with `evals/labels/java-review.json`) and `fixtures/java-lifecycle/` (H1–H5 multi-round lifecycle fixture). `prompts/discover.md` (`f9b87fd`) clarifies incremental patch scope (`sourceSha` vs `merge-base/`) and returning `{"candidates":[]}` when no defect exists.

### 1.2 Proposed Segment 4 change

| Subsystem | Proposed Segment 4 change |
| --- | --- |
| **Local append-only JSONL history** | Add `src/local-store.ts` using per-invocation append-only `.jsonl` journals (`O_CREAT\|O_EXCL\|O_NOFOLLOW`, `0700`/`0600`, `fsync` + directory `fsync`) outside all Git checkouts, physically separated into `journals/review/<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl` and pinned `journals/eval/<batchId>/<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl`. Local `review` CLI and `eval` own the journal lifecycle (`runReview` remains history-free so Actions PR runs never touch local disk). Query via `bun run history` (newest-first early-stop for `review`) and maintain disk bounds via dry-run-by-default `bun run history -- prune`. |
| **Fixed 24-snapshot Java suite** | Build 8 independently structured Java scenario families (4 `dev` + 4 `acceptance`, 4 defect categories × 3 snapshots: `base → defect`, `base → normal`, `defect → fix`) with deterministic Git SHAs and external controller-only Java assertions (`evals/assertions/`) and separated truth labels (`evals/labels/{dev,acceptance}/`). |
| **Evaluation runner & pure metrics** | Add `src/eval.ts` and pure `src/eval-metrics.ts`. Freeze case schedules, truth digests, configs, prices, and acceptance rules in the durable store before the first model call. Separate machine observations from immutable predecessor-DAG human adjudications (`eval adjudicate`). Keep failed, interrupted, unfinished, and `budget-truncated` runs inside known-defect denominators; encode zero-denominator and pending/conflicting `N/A` in the `Ratio` type; record `acceptance-observed` before reading acceptance labels. |
| **Shared review engine & eval-only Control A** | Extract the reusable execution core into restricted `src/review-engine.ts` with a closed `purpose` union (`verified-review` \| `eval-discovery-observation`), enforced by `scripts/check-boundaries.ts` inside `bun run typecheck`, closed worker wire schemas, and runtime handoff rejection. Paired Arm A projects validated discovery candidates through shared `selectDisplayCandidates` (no fabricated `keep`); full-flow Arm A runs the same engine under `segment-3-budget-v1` and returns an observation type incompatible with `ReviewResult`/`PrReviewResult`. |
| **Concurrent specialists & change tiering (Control B)** | Add `src/orchestration.ts` with one canonical `SPECIALISTS` registry (`boundary`, `logic`, `contract`), deterministic static tiering (`trivial` / `lite` / `full`; `trivial` never skips review; `lite` runs monolithic so small 1-file diffs never drop a concern), plus an explicit `forced-specialists` policy so Control B cleanly compares `monolithic` vs `forced-specialists` vs `tiered-specialists` on the 24 fixtures. Upgrade `opencode-v227.ts` and `request-policy.ts` to explicit per-session registration, per-session submission tracking, isolated discovery-group abort, shared `SessionEventBus` (`session.execution.*` + `session.status` + 1 s backstop), and deterministic round-robin 8-candidate admission with short registry-derived IDs (`B-1`, `L-1`, `C-1`) and content-digest provenance. |
| **Tiered model routing & fingerprints** | Add `src/model-routing.ts` with extensible per-phase `ModelRouteTarget` structures constrained in Segment 4 to the same provider, endpoint, and API key (`REVIEW_MODEL_ID` for discovery, optional `REVIEW_VERIFICATION_MODEL_ID` for verification and rechecks; cross-vendor mixes use an OpenAI-compatible gateway such as OpenRouter or LiteLLM under one endpoint and key). Register both models inside one `OpenCode.create()` host, attribute tokens per phase/model, look up dated `evals/prices.json` (never inventing cost), and replace single-model identity with `fingerprintVersion: 2` and `run-manifest.json` schema version 3. |
| **PR triggers & churn guardrail** | Shift default `examples/caller.yml` to Mode 1 (`pull_request: [opened, reopened, ready_for_review]` without `edited` or default `synchronize`), plus in-PR `/ai-review` / `/ai-review run` (`issue_comment: [created]`, write/admin verified) and `workflow_dispatch`. Because the product is unreleased (`PLAN.md` Segment overview), evolve `CommentState` directly to `schemaVersion: 3` (adding `consecutiveUnconvergedAutoRuns`) and update `triggerSchema` directly (dropping `"edited"`, adding `comment`). Add `src/churn-guard.ts` for opt-in `synchronize` callers: reads `CommentState` directly with zero Actions workflow-history API calls, admits manual/comment triggers and same-run retries unconditionally, pauses excess unconverged pushes before Git fetch or model calls with zero comment writes, and skips `publish`. |

---

## 2. Caller-visible usage (usage first)

The caller's CLI and TypeScript usage is the specification. Every schema and signature in Section 4 derives from these surfaces.

### 2.1 CLI commands, outputs, and exit codes

```sh
# 1. Local review (automatically commits immutable run records to user-local JSONL history)
bun run review -- --repo /work/orders --base main --head HEAD --out /tmp/orders-review-001

# Optional tiered routing (same provider/endpoint/key) and orchestration selection:
REVIEW_VERIFICATION_MODEL_ID=verifier-model \
bun run review -- --repo /work/orders --base main --head HEAD --out /tmp/orders-review-002

# 2. Query durable local history (survives deletion of /tmp/orders-review-* and 7-day Actions artifacts)
bun run history -- --limit 20
bun run history -- --run 82a513cc-dc3f-4406-abd2-74dad907e6ef
bun run history -- --batches --suite dev --limit 10

# 2b. Inspect storage usage and prune expired sealed review shards (dry-run by default; pinned eval/ never touched)
bun run history -- prune
bun run history -- prune --older-than 90d --max-size 200MB --keep-min 20 --apply

# 3. Fixed evaluations (reuses real review flow; writes batch views + durable store records)
bun run eval -- --suite dev --config evals/configs/baseline.json --out /tmp/eval-baseline
bun run eval -- --suite dev --family dev-null --config evals/configs/control-b.json --out /tmp/eval-cb-null
bun run eval -- --suite dev --case dev-null:defect --config evals/configs/prompt-v2.json --out /tmp/eval-p2
bun run eval -- --suite acceptance --config evals/configs/release-candidate.json --out /tmp/eval-acceptance

# 4. Append immutable human adjudication decisions & recompute metrics
bun run eval -- adjudicate --batch 2382f3ab-0d90-44fa-aac7-f17ff393015e --input /tmp/decisions.json
bun run eval -- report --batch 2382f3ab-0d90-44fa-aac7-f17ff393015e --out /tmp/eval-report

# 5. Compare two batches (by durable batch ID, even after scratch batch directories are deleted)
bun run eval -- compare \
  --baseline 2382f3ab-0d90-44fa-aac7-f17ff393015e \
  --candidate 6c4f1892-5bd6-4139-9369-de5b8da53f06 \
  --out /tmp/eval-comparison
```

#### Environment variables (controller boundary)

| Variable | Owner | Contract |
| --- | --- | --- |
| `REVIEW_HISTORY_DIRECTORY` | `src/local-store.ts` | Optional override for `$XDG_DATA_HOME/ai-code-review/` or `~/.local/share/ai-code-review/` (primarily for tests). Never read from target repository config; never passed to workers. |
| `REVIEW_MODEL_PROVIDER_ID`, `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, `REVIEW_MODEL_API_KEY` | `src/model-routing.ts` | Authoritative primary connection (used for discovery, and for verification/recheck when `REVIEW_VERIFICATION_MODEL_ID` is unset). |
| `REVIEW_VERIFICATION_MODEL_ID` | `src/model-routing.ts` | Optional model ID on the **same provider, endpoint, and API key** used for independent verification and rechecks. Cross-provider/cross-endpoint overrides are rejected explicitly in Segment 4 (cross-vendor discovery/verification mixes can route through a single OpenAI-compatible gateway such as OpenRouter or LiteLLM). |

#### Outputs and exit codes

| Command | Stdout | Stderr | Exit `0` | Exit `1` |
| --- | --- | --- | --- | --- |
| `bun run review -- --repo ...` (local) | One JSON line `{ runDirectory, result, history }` where `history` is `{ kind: "committed", runId, recordDigest }` or `{ kind: "failed", runId, code }` | Sanitized error only | `result.status` is `complete`, `partial`, or `skipped` **and** `history.kind === "committed"` | Invalid args, unsafe history root, `result.status === "failed"`, or `history.kind === "failed"` |
| `bun run review -- review ...` (PR) | Existing `reviewPrSummaryLine(outcome)` | Progress JSONL / sanitized error | `complete`, advisory `partial`, `skipped` | `failed`, red-job partial, or invalid input |
| `bun run review -- publish ...` | Existing `PublishCommandOutcome` JSON | Progress JSONL / sanitized error | `published`, `retained` | `rejected`, `failed`, red review job |
| `bun run history -- ...` | One JSON object `{ records, issues, digest }` (or human table with `--format text`) | Sanitized error only | Selected history is intact and readable (an unterminated final fragment is reported as `incomplete-tail` without failing unrelated committed records) | Invalid args, unsafe root, unsupported schema version, or damaged complete frame affecting selected records |
| `bun run history -- prune ...` | One JSON object `{ applied, summary, plan, deleted, errors }` (`applied: false` by default dry-run) | Sanitized error only | Dry-run plan computed or eligible sealed `journals/review/` shards unlinked cleanly (`journals/eval/` untouched) | Invalid args, unsafe root, symlink/path-escape rejection, or unlink failure |
| `bun run eval -- --suite ...` | One JSON line `{ batchId, status, scheduled, completed, failed, unfinished, pendingAdjudications, out, history }` | Progress lines / sanitized error | Every scheduled slot reached a durable terminal observation without execution failure or store corruption (pending human adjudication is explicit and exits `0`) | Invalid config/selection/args, existing `out`, unsafe root, interruption, any failed scheduled execution, or persistence failure |
| `bun run eval -- adjudicate ...` | One JSON line `{ batchId, accepted, duplicate, pendingAdjudications }` | Sanitized error only | Decisions validated and durably committed | Invalid observation/candidate/predecessor references, revision conflict, or write failure |
| `bun run eval -- report ...` | One JSON line `{ batchId, inputsDigest, metricsPath, summaryPath, pendingAdjudications }` | Sanitized error only | Recomputed purely from durable store and exported atomically | Missing/corrupt batch or invalid args |
| `bun run eval -- compare ...` | One JSON line `{ decision, baselineBatchId, candidateBatchId, changedCases, reasons, out }` where `decision` is `"promote" \| "keep-baseline" \| "inconclusive" \| "not-comparable"` | Sanitized error only | Comparison successfully computed (including `"keep-baseline"`, `"inconclusive"`, and `"not-comparable"` — an experiment outcome is not a command crash) | Invalid args, missing batch, or corrupt history input |

### 2.2 PR workflow usage (`.github/workflows/review.yml`, `action.yml`, & `examples/caller.yml`)

Two optional inputs are added to `.github/workflows/review.yml` (updating the caller template `examples/caller.yml` alongside the reusable workflow since the product is unreleased):

- `verification-model-id` (string, default `""`): when nonempty, selects the verification and recheck model under the same `model-provider-id`, `model-base-url`, and `model-api-key`. Passed only to the `review` job, matching `model-provider-id`, `model-base-url`, and `model-id` in Segments 2 and 3. The `publish` job receives no model secrets or routing inputs and validates `manifest.routing` schema validity and equality with `fingerprintInput.routing`.
- `automatic-follow-up-limit` (number/string, default `"2"`, validated integer range `0..20`): applies when a repository enables `pull_request` `synchronize` automatic follow-up runs; allows 1 initial automatic `pull_request` run plus `N` unconverged automatic follow-ups before pausing automatic churn (resetting automatically whenever a published report is complete with 0 open findings).

**Default caller workflow trigger profile (Mode 1 — Auto on Ready + Active Follow-up):**

`examples/caller.yml` subscribes to:
- `pull_request`: `types: [opened, reopened, ready_for_review]` — drops `edited` (non-code title/body edits) and omits `synchronize` by default so repeated work-in-progress pushes do not burn caller-paid API tokens;
- `issue_comment`: `types: [created]` — enables in-PR active triggering via exact single-line `/ai-review` or `/ai-review run`, gated in workflow `if:` by PR-only (`github.event.issue.pull_request != null`), non-Bot actor, `author_association` in `["OWNER", "MEMBER", "COLLABORATOR"]`, and exclusion of Segment 3 finding dispositions (`/ai-review G...`);
- `workflow_dispatch`: `inputs.pr` — always-available manual trigger from Actions UI or `gh workflow run`.

```yaml
# Default caller trigger & PR-number resolution in examples/caller.yml (Mode 1)
on:
  pull_request:
    types: [opened, reopened, ready_for_review]
  issue_comment:
    types: [created]
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request number to review
        type: string
        required: true
```

Repositories that prefer automatic incremental rechecks on every push simply add `synchronize` (`types: [opened, synchronize, reopened, ready_for_review]`) in their caller workflow; `automatic-follow-up-limit` protects against unbounded churn.

**Concurrency guidance:** `.github/workflows/review.yml` owns the single per-PR concurrency group (`ai-code-review-v1-${{ github.repository_id }}-pr-${{ inputs.pr }}`, `cancel-in-progress: false`), which is entered only after the caller `review` job's `if:` filter admits a matching PR event, `/ai-review` command, or `workflow_dispatch`. Callers must **not** add an unguarded per-PR `concurrency` block at the top level of a caller workflow subscribed to `issue_comment`, or unrelated human discussion comments could queue behind or cancel active runs; if a caller ever adds workflow-level concurrency, it must route non-matching comments to `noop-${{ github.run_id }}`.

`action.yml` adds trusted outputs `admission` (`admit` | `pause` | `ignore`), `guard-reason`, `guard-used`, and `guard-limit`.
- When `admission == 'admit'`, the `review` job runs normally and hands the package off to `publish`. Ordinary `skipped` PR outcomes (`draft`, `closed`, `fork`, `no-changes`) stay under `admit` so `publish` records `CommentState.lastAttempt` as required by `PLAN.md`.
- When `admission == 'pause'` (an opt-in `synchronize` push exceeded `automatic-follow-up-limit`) or `admission == 'ignore'` (an `issue_comment` event failed exact `/ai-review` or `/ai-review run` matching, targeted an issue, came from a bot, or lacked verified `write` or `admin` permission):
  1. The `review` job runs zero Git fetches and zero model calls, uploads no handoff artifact, writes a status notice to `$GITHUB_STEP_SUMMARY` (with `/ai-review` and `workflow_dispatch` instructions when paused), and exits `0`.
  2. The `publish` job checks `if: ${{ always() && !cancelled() && needs.review.outputs.admission != 'pause' && needs.review.outputs.admission != 'ignore' }}`, skips execution, and makes zero GitHub comment writes, preserving any existing PR comment byte-for-byte.

### 2.3 Realistic TypeScript call sites

```ts
// Call Site 1: Local CLI controller owns the durable history lifecycle; runReview stays history-free.
import { openJournal, resolveStoreLocation } from "./local-store"
import { resolveModelRouting } from "./model-routing"
import { runReview } from "./review"

const location = await resolveStoreLocation({ env: process.env, forbiddenCheckouts: [repoPath] })
const journal = await openJournal({ location, scope: { kind: "review" }, deadlineEpochMs: Date.now() + 600_000, secrets })
const run = await runReview(
  { repo: repoPath, base: baseSha, head: headSha, out: runDir },
  { model: () => ({ routing: resolveModelRouting({ env: process.env }), apiKey }) },
)
const history = await commitLocalRun(journal, run)
// Deleting runDir does not erase run metadata, citations, coverage, or usage from history.
```

```ts
// Call Site 2: Targeted evaluation batch reusing the real review flow.
import { runEvaluation } from "./eval"

const batch = await runEvaluation({
  suite: "dev",
  configPath: "evals/configs/control-b.json",
  out: "/tmp/eval-control-b-null",
  selection: { kind: "family", id: "dev-null" },
})
// batch.batchId identifies the frozen schedule and observations in durable local history.
```

```ts
// Call Site 3: Recomputing comparison from durable journals after scratch directories are deleted.
import { compareEvaluations } from "./eval"

const comparison = await compareEvaluations({
  baseline: previousBatchId,
  candidate: batch.batchId,
  out: "/tmp/eval-comparison",
})
// comparison.decision is "promote" | "keep-baseline" | "inconclusive" | "not-comparable".
```

---

## 3. Module ownership and trust boundaries

### 3.1 Trust boundary diagram

```text
UNTRUSTED INPUTS                         TRUSTED CONTROLLER                        TRUSTED DURABLE OUTPUTS
──────────────────────────────────       ──────────────────────────────────        ──────────────────────────────────
Target Git repo / patches / REVIEW.md ─▶ src/context.ts (read-only material/)   ─▶ Isolated worker (worker-process.ts)
                                            │ zero labels, .git, AGENTS.md,           └─ OpenCode 2.2.7 host (1 provider, 1-2 models)
Model tool calls & JSON responses    ◀──────┤ symlinks, or secrets                       ├─ context-limits (512KiB global, 32KiB/tool)
                                            ▼                                            ├─ review-output (per-session bindings)
GitHub API (PR, comments, runs)      ─▶ src/github.ts (strict Zod boundary)              └─ request-policy (explicit session registry)
                                            │
Env / CLI / local JSONL shards       ─▶ src/local-store.ts (admission + redact.ts) ─▶ $XDG_DATA_HOME/ai-code-review/ (0700/0600)
                                            │                                         ├─ journals/review/<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl
                                            │                                         └─ journals/eval/<batchId>/<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl
Eval configs / labels / prices       ─▶ src/eval.ts + src/eval-metrics.ts
                                        (labels NEVER cross into context.ts)       <batchDir>/{batch.json,cases.jsonl,
                                                                                   judgements.jsonl,metrics.json,summary.md}
```

### 3.2 Complete module delta and build-enforced import boundaries

| Path | Action | Domain ownership | Trust boundary & invariant check |
| --- | --- | --- | --- |
| `src/redact.ts` | **New** | Pure, zero-I/O redaction floor (`redactFloor`) shared by `src/local-store.ts`, `src/pr-review.ts`, `src/publish.ts`, and `src/comment.ts`. Strips control bytes (`[\x00-\x1f\x7f]`) before scrubbing active runtime secrets (when supplied) and fixed credential patterns. | Keeps Actions PR runs free of any import of `src/local-store.ts`. Pure deterministic function with no I/O or environment access. |
| `src/local-store.ts` | **New** | Root admission (ancestry `.git` file/dir walk, symlink rejection, `0700` check before `mkdir`), physical directory isolation (`journals/review/` vs pinned `journals/eval/<batchId>/`), chronological shard filenames (`<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl`), `O_CREAT\|O_EXCL\|O_NOFOLLOW`, `0600`, `fsync` + dir `fsync`, delegates frame redaction to `src/redact.ts`, `shard-sealed` close marker, newest-first early-stop reads, unterminated-tail vs damaged-complete-row quarantine, and `pruneReviewHistory` (`--dry-run` default, `--apply` unlink on `journals/review/` only). | Env, paths, and JSONL bytes are untrusted. Exposes only `resolveStoreLocation`, `openJournal`, `readHistory`, `pruneReviewHistory`, and inferred domain types. |
| `src/model-routing.ts` | **New** | Single owner of extensible `ModelRouting` (`discovery`, `verification`, `recheck` route targets constrained in Segment 4 to one `providerId`, normalized credential-free `endpoint`, and API key), `resolveModelRouting`, and dated `evals/prices.json` lookup. Absorbs `normalizeCredentialFreeEndpoint` from `state.ts` (eliminating any `state → scope → model-routing → state` cycle). | Rejects cross-provider/cross-endpoint routing in Segment 4 and credential-bearing URLs. API keys never enter `ModelRouting`. |
| `src/orchestration.ts` | **New (restricted)** | Single canonical `SPECIALISTS` registry (`boundary`, `logic`, `contract`), deterministic `planDiscovery` (`trivial` / `lite` / `full`; `monolithic`, `tiered-specialists`, `forced-specialists`), short registry-derived candidate IDs (`B-1`, `L-1`, `C-1`) with content-digest provenance, and deterministic round-robin `mergeDiscovery` capped at 8. | Pure functions; never reads labels or mutable Git checkouts. `specialistSchema.options` is the sole list of specialist roles. |
| `src/review-engine.ts` | **New (restricted)** | Reusable preparation-to-terminal execution core shared by `src/review.ts` and `src/eval.ts`. Accepts closed `EngineRequest` (`purpose: "verified-review" \| "eval-discovery-observation"`). Owns no GitHub I/O and no local-store I/O. | **Build-enforced boundary**: only `src/review.ts`, `src/eval.ts`, and `src/review-engine.test.ts` may import it. |
| `src/review.ts` | **Modified** | Production verified-review facade (`runReview`). Calls `executeReview({ purpose: "verified-review", ... })` exclusively. Stays history-free so `pr-review.ts` on Actions never touches local storage. Migrates `configuration`/`getModelConfiguration` to one lazy `model` getter and `budget`/`timeoutMs` to one discriminated `timing` union. | Cannot construct an unverified result or pass `eval-discovery-observation`. |
| `src/eval.ts` | **New** | Evaluation coordinator (`runEvaluation`, `adjudicateEvaluation`, `reportEvaluation`, `compareEvaluations`). Freezes schedule + truth revision + provenance (`dirtyWorktree` included) before first model call; commits `acceptance-observed` before reading acceptance labels; runs real `runReview` for standard/B/Control-B arms and `executeReview({ purpose: "eval-discovery-observation" })` for full-flow Control A; projects paired Arm A via shared `selectDisplayCandidates`. | Strictly excluded from production imports by `scripts/check-boundaries.ts`. Labels stay inside controller; never passed to `context.ts` or workers. |
| `src/eval-metrics.ts` | **New (restricted)** | Pure reduction from frozen schedules, observations, predecessor-DAG human adjudications, and price tables to `MetricReport`, `Comparison`, and `summary.md`. | Zero I/O, clock, env, or model dependencies. Hand-recomputable. |
| `src/churn-guard.ts` | **New** | Pure admission decision `decideAutomaticAdmission` over `trigger`, `attempt`, `followUpLimit`, and existing `CommentObservation` (`CommentState` `schemaVersion: 3` `consecutiveUnconvergedAutoRuns`), plus `nextUnconvergedAutoRuns`. Formats fixed Actions summary notice. | Zero Actions workflow-history API calls; zero comment writes on `pause` or `ignore`. |
| `src/contracts.ts`, `src/report.ts` | **Modified** | Extract shared `selectDisplayCandidates` (dedup + 5-issue cap) used by `deriveKeepPublication` (after `keep` filter) and eval-only Arm A projection (after reference validation). Add explicit `budget-truncated` vs `run-failed` distinction and discovery-loss provenance in replay artifacts. | `PublishedIssue` / `ReviewResult` still strictly require a `keep` verification. |
| `src/discovery.ts`, `src/phase-validation.ts` | **Modified** | Build metadata-only specialist prompts pointing at `material/` without duplicating diffs; parent-validate each specialist output independently; recompute `mergeDiscovery` in parent; classify partial specialist failures per partition so surviving peers proceed to verification (`status = "partial"`). | Worker output remains untrusted across the subprocess boundary. |
| `src/runtime/*` | **Modified** | Re-grounded on `feat/segment-3` (preserves proxy env in `buildWorkerEnvironment` and `modelTransportFetch` redirect policy). Replaces free `prompts` with closed `workerInputSchema` (`purpose` union + derived specialist job schemas). Registers 1–2 model IDs on one provider; replaces global `phaseState`/`submission` with explicit `RequestPolicy.register(sessionId, phase)` and per-session `SessionRegistration`; uses one shared `SessionEventBus` (`session.execution.*` + `session.status` + 1 s poll backstop); isolates discovery-group `AbortController` from verification; keeps one synchronous 512 KiB / 32 KiB `ReadBudget` arbiter. | Enforces `segment-3-budget-v1` (600 s), 512 KiB total / 32 KiB per-tool read cap, and 256 request ledger identically across monolithic and specialist runs. |
| `src/scope.ts`, `src/state.ts`, `src/pr-contracts.ts`, `src/handoff.ts`, `src/pr-review.ts`, `src/publish.ts`, `src/feedback.ts`, `src/comment.ts`, `src/product-identity.ts` | **Modified** | Direct unreleased contract updates: `reviewFingerprintInputSchema` moves to `fingerprintVersion: 2` (`routing`, `orchestration`, derived prompt registry digests); `run-manifest.json` moves to `schemaVersion: 3` replacing `model` with `routing`, and `handoff.ts` checks `manifest.routing` schema validity and equality with `fingerprintInput.routing` without passing model inputs into `publish`; `pr-review.ts` scrubs finding prose via `src/redact.ts` (active secrets and fixed patterns) before `buildStateProposal` and handoff serialization, and `publish.ts` (`summarize`) plus `comment.ts` (`sanitizeCommentText`) apply control-byte stripping and fixed-pattern redaction from `src/redact.ts` before rendering comments; `triggerSchema` drops `"edited"` and adds `{ kind: "comment", commentId }`; `CommentState` evolves directly to `schemaVersion: 3` adding `consecutiveUnconvergedAutoRuns` (and rendering an opt-in pause notice in the comment body when a published run reaches the limit); `feedback.ts` uses shared `isReviewTriggerCommand` so `/ai-review` and `/ai-review run` trigger comments never generate false feedback rejections. | Strict fail-closed rejection on unsupported schema versions with zero legacy conversion shims. |
| `src/github.ts`, `src/action-entry.ts`, `.github/workflows/review.yml`, `action.yml`, `examples/caller.yml`, `scripts/workflows.ts` | **Modified** | `github.ts` adds `issueCommentEventSchema`, parses `GITHUB_EVENT_NAME: "issue_comment"`, and enforces PR-only / non-Bot / exact command grammar / `readEffectivePermission` (`write` \| `admin`). `action-entry.ts` runs admission + authorization checks before snapshot/model work and emits trusted `admission` outputs; `examples/caller.yml` shifts to Mode 1 defaults (`opened`, `reopened`, `ready_for_review`, `issue_comment`, `workflow_dispatch`); paused/ignored runs skip `publish` with zero comment writes. | Target repo cannot influence admission, permission check, or routing. Publish job never receives `model-api-key`. Bare-repo `git cat-file` never checks out or runs PR code. |
| `src/cli.ts` | **Modified** | Adds `history` (including `history prune`), `eval`, `eval adjudicate`, `eval report`, `eval compare`; wires local-store lifecycle around `review-local` so local reviews commit durably into `journals/review/` and exit `1` on persistence failure. | Thin parsing/dispatch boundary; exposes zero verification-skip flag. |
| `scripts/check-boundaries.ts` | **New** | Build-time import-graph verifier invoked by `bun run typecheck` using `Bun.Transpiler({ loader: "ts" }).scanImports()` + rejection of non-literal dynamic `import(expr)` in production files. | Fails `typecheck` if any production file imports `eval*`, `fixtures/`, `evals/labels/`, or `review-engine.ts` (outside `review.ts`/`eval.ts`). |
| `fixtures/java-eval/`, `src/fixtures/java-eval.ts`, `evals/` | **New** | 8 Java scenario families (4 `dev`, 4 `acceptance`), `evals/cases.json`, `evals/labels/{dev,acceptance}/*.json`, `evals/assertions/{dev,acceptance}/*`, `evals/configs/*.json`, `evals/prices.json`, `evals/engineering.json`, `prompts/specialists/{boundary,logic,contract}.md`. | Labels and assertions live strictly outside every generated Git repo and `material/`. |

---

## 4. Data contracts, identities, and unconstructable states

All boundary schemas use Zod `4.6.7` (`z.strictObject`). Internal wire frames stay private inside their owner modules; callers see inferred domain types only.

### 4.1 Model routing, pricing, and fingerprint v2 (`src/model-routing.ts`, `src/scope.ts`)

```ts
// src/model-routing.ts — single owner of routing, endpoint normalization, and dated prices.
import { z } from "zod"

function normalizeCredentialFreeEndpoint(value: string): string {
  // TODO Move exact normalization from state.ts: require http(s), reject username/password/query/fragment,
  //      lowercase origin, strip trailing slashes (preserve "/" when path empty).
  throw new Error("not implemented")
}

const endpointSchema = z.string().transform(normalizeCredentialFreeEndpoint)
const modelIdSchema = z.string().trim().min(1).max(256)
const providerIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
const modelRouteTargetSchema = z.strictObject({
  providerId: providerIdSchema,
  endpoint: endpointSchema,
  id: modelIdSchema,
  parameters: z.strictObject({ kind: z.literal("sdk-default-v227") }),
})
export type ModelRouteTarget = z.infer<typeof modelRouteTargetSchema>

export const modelRoutingSchema = z.strictObject({
  version: z.literal("phase-routing-v1"),
  discovery: modelRouteTargetSchema,
  verification: modelRouteTargetSchema,
  recheck: modelRouteTargetSchema,
})
  .refine(
    (r) =>
      r.verification.providerId === r.discovery.providerId &&
      r.verification.endpoint === r.discovery.endpoint &&
      r.recheck.providerId === r.discovery.providerId &&
      r.recheck.endpoint === r.discovery.endpoint,
    "Segment 4 requires verification and recheck to share discovery's provider and endpoint",
  )
  .refine((r) => r.recheck.id === r.verification.id, "Segment 4 rechecks use the verification route")
export type ModelRouting = z.infer<typeof modelRoutingSchema>

export const priceEntrySchema = z.strictObject({
  providerId: z.string().min(1).max(64),
  modelId: modelIdSchema,
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  currency: z.literal("USD"),
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  basis: z.string().trim().min(1).max(500),
})
export const priceTableSchema = z.strictObject({
  schemaVersion: z.literal(1),
  entries: z.array(priceEntrySchema),
})
export type PriceTable = z.infer<typeof priceTableSchema>

export function resolveModelRouting(input: { env: Readonly<Record<string, string | undefined>> }): ModelRouting {
  // TODO Parse REVIEW_MODEL_PROVIDER_ID, REVIEW_MODEL_BASE_URL, REVIEW_MODEL_ID, and optional REVIEW_VERIFICATION_MODEL_ID.
  // TODO Populate extensible per-phase ModelRouteTarget objects; default verification and recheck to discovery when REVIEW_VERIFICATION_MODEL_ID is unset/empty.
  // TODO Reject unsupported cross-provider/cross-endpoint overrides explicitly in Segment 4 (cross-vendor mixes route via OpenRouter/LiteLLM under one endpoint and key).
  throw new Error("not implemented")
}

export function lookupModelPrice(
  table: PriceTable,
  model: { providerId: string; modelId: string },
  asOfDate: string,
): z.infer<typeof priceEntrySchema> | null {
  // TODO Return newest entry matching (providerId, modelId) with effectiveDate <= asOfDate, or null (never invent cost).
  throw new Error("not implemented")
}
```

```ts
// src/scope.ts — fingerprintVersion: 2 (replaces single-model fingerprint input).
export const reviewFingerprintInputSchema = z.strictObject({
  fingerprintVersion: z.literal(2),
  productSourceDigest: digestSchema,
  sdkVersion: z.literal("2.2.7"),
  routing: modelRoutingSchema,
  discoverPromptDigest: digestSchema,
  verifyPromptDigest: digestSchema,
  orchestration: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("monolithic") }),
    z.strictObject({ kind: z.literal("tiered-specialists"), classifierVersion: z.literal("scope-v1"), registryDigest: digestSchema }),
    z.strictObject({ kind: z.literal("forced-specialists"), registryDigest: digestSchema }),
  ]),
  baseRulesDigest: digestSchema.nullable(),
  limits: reviewLimitsSchema,
  budgetPolicyVersion: z.literal("segment-3-budget-v1"),
  effectiveReviewMs: z.literal(600_000),
})
```

*Unconstructable states:* A routing object cannot contain an API key, a credential-bearing URL, a verification/recheck route pointing to a different provider or endpoint in Segment 4, or a recheck model diverging from verification. A fingerprint cannot omit routing or orchestration policy, and cannot vary on API keys or realized change tier.

C5 implemented phase routes, fingerprint v2, and manifest v3. C7 advances
`review-result.json` to schema v3 and `run-manifest.json` to schema v4 because
the persisted trigger union now includes authorized comments and rejects
`edited`. Only the current schemas are accepted.
Frozen evaluation batches use schema version 3 with `provenance.routing` and
the specialist registry digest. Evaluation configs use version 2; reports use
`metrics-v3`.
Earlier batch versions are unsupported by the current evaluator; their original
journals and frozen C4 reports remain reproducible at the recorded Git revision.
Per-session model IDs and usage survive in replay and durable observations.
Price coverage requires every configured phase model. Missing phase attribution
or missing prices cannot produce a complete money-cost estimate.

### 4.2 Specialist registry, change-scope tiering, and candidate merge (`src/orchestration.ts`)

```ts
// src/orchestration.ts — single source of truth for specialists, tiering, and deterministic merge.
import { z } from "zod"
import type { Candidate, Snapshot } from "./contracts"
import type { ContextManifest } from "./context"

export const SPECIALISTS = [
  { id: "boundary", prefix: "B", prompt: "specialists/boundary.md", concern: "null and boundary safety" },
  { id: "logic", prefix: "L", prompt: "specialists/logic.md", concern: "branch, filter, and control flow" },
  { id: "contract", prefix: "C", prompt: "specialists/contract.md", concern: "return compatibility and computed results" },
] as const

export type Specialist = (typeof SPECIALISTS)[number]["id"]
// Derived directly from SPECIALISTS — zero hand-synced lists.
const specialistIds = SPECIALISTS.map((s) => s.id) as [Specialist, ...Specialist[]]
export const specialistSchema = z.enum(specialistIds)

export const discoveryPolicySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("monolithic") }),
  z.strictObject({ kind: z.literal("tiered-specialists"), classifierVersion: z.literal("scope-v1") }),
  z.strictObject({ kind: z.literal("forced-specialists") }), // Required for Control B on 1-2 file fixtures
])
export type DiscoveryPolicy = z.infer<typeof discoveryPolicySchema>
export type ChangeTier = "trivial" | "lite" | "full"

export type PlannedDiscovery =
  | { kind: "none"; reason: "no-changes" | "all-omitted" }
  | { kind: "monolithic"; tier: ChangeTier; maxSteps: 6 | 12; reasons: readonly string[] }
  | { kind: "specialists"; tier: ChangeTier; roles: readonly Specialist[]; maxStepsPerRole: 12; reasons: readonly string[] }

export type SpecialistObservation =
  | { kind: "complete"; role: Specialist; candidates: readonly Candidate[] }
  | { kind: "incomplete"; role: Specialist; cause: "budget-truncated" | "timeout" | "request-limit" | "invalid-output" | "not-started"; message: string }

export type CandidateOrigin = { role: "monolithic" | Specialist; localId: string; contentDigest: string }
export type CandidateDisposition =
  | { kind: "admitted"; candidateId: string; origins: readonly CandidateOrigin[] }
  | { kind: "exact-duplicate"; origin: CandidateOrigin; retainedId: string }
  | { kind: "candidate-cap"; candidate: Candidate; origins: readonly CandidateOrigin[] }

export type DiscoveryMerge = {
  candidates: Candidate[] // max 8, short IDs ("B-1", "L-1", "C-1") for model ergonomics
  dispositions: CandidateDisposition[]
  incompleteRoles: Extract<SpecialistObservation, { kind: "incomplete" }>[]
}

export function planDiscovery(input: { context: ContextManifest; policy: DiscoveryPolicy }): PlannedDiscovery {
  // TODO No changes / all omitted -> { kind: "none", ... }.
  // TODO Classify tier deterministically from ContextManifest + captured patch byte/line stats (never reread Git):
  //      - partial context -> ALWAYS "full".
  //      - 0 code files, >=1 doc file (*.md/*.txt/*.rst/LICENSE/NOTICE/.gitignore), no rename/delete -> "trivial".
  //      - <=2 code files, <=60 changed lines, no rename/delete -> "lite".
  //      - otherwise -> "full".
  // TODO Map (policy, tier) -> plan:
  //      - monolithic -> monolithic(maxSteps: 12)
  //      - tiered-specialists:
  //          trivial -> monolithic(maxSteps: 6)   // NEVER skips review!
  //          lite    -> monolithic(maxSteps: 12)  // Never drops a specialist concern on 1-2 file changes!
  //          full    -> specialists(roles: all 3 in SPECIALISTS order)
  //      - forced-specialists -> specialists(roles: all 3) regardless of tier (Control B isolation arm).
  throw new Error("not implemented")
}

export function mergeDiscovery(input: {
  snapshot: Snapshot; planned: PlannedDiscovery; observations: readonly SpecialistObservation[]
}): DiscoveryMerge {
  // TODO Validate exactly one observation per planned role (parent repeats validation).
  // TODO Compute deterministic contentDigest = sha256(canonicalJson([snapshot, role, localId, candidate])) for provenance.
  // TODO Assign short model-ergonomic IDs `${spec.prefix}-${seq}` in canonical SPECIALISTS registry order.
  // TODO Interleave round-robin across SPECIALISTS order ([B[0], L[0], C[0], B[1], ...]) independent of completion timing.
  // TODO Collapse exact (path, startLine, endLine, normalizedRootCause) matches; record exact-duplicate dispositions.
  // TODO Admit first 8 unique candidates; record every candidate past 8 as candidate-cap (forces partial coverage).
  throw new Error("not implemented")
}
```

### 4.3 Shared review engine and eval-only Control A (`src/review-engine.ts`, `src/review.ts`, `src/contracts.ts`)

```ts
// src/contracts.ts — single owner of display deduplication and 5-issue publication cap.
export type DisplaySelection = { displayed: Candidate[]; duplicateIds: string[]; cappedIds: string[] }
export function selectDisplayCandidates(candidates: readonly Candidate[]): DisplaySelection {
  // TODO Exact (path, startLine, endLine, normalizedRootCause) dedup in input order; slice MAX_PUBLISHED_ISSUES (5).
  // TODO deriveKeepPublication() filters decision === "keep" and delegates here.
  throw new Error("not implemented")
}

// src/review-engine.ts — restricted internal module (importable ONLY by review.ts and eval.ts).
export type ModelConnection = { routing: ModelRouting; apiKey: string }
export type EngineRequest =
  | (SharedEngineInput & { purpose: "verified-review"; hooks: VerifiedReviewHooks })
  | (SharedEngineInput & { purpose: "eval-discovery-observation"; experiment: { batchId: string; observationId: string } })

export type DiscoveryEvidence = {
  context: ContextManifest; candidates: Candidate[]; merge: DiscoveryMerge
  discoveryDigest: string; durationMs: number; readBytes: number; usage: Usage
}

export type EngineOutcome =
  | { kind: "verified"; run: EngineReviewRun; discoveryEvidence: DiscoveryEvidence }
  | { kind: "candidate-observation"; evidence: DiscoveryEvidence; terminal: "complete" | "partial" | "budget-truncated" | "failed"; failureCode: string | null }

export async function executeReview(request: EngineRequest): Promise<EngineOutcome> {
  // TODO Shared preparation, lazy model load, absolute budget, discovery, parent citation validation, cleanup.
  // TODO purpose === "verified-review": independently verifies every candidate and returns { kind: "verified", ... }.
  // TODO purpose === "eval-discovery-observation": stops after validated discovery under the exact same
  //      segment-3-budget-v1 stage reservations (never constructs ReviewResult, VerifiedIssue, keep, or handoff).
  throw new Error("not implemented")
}
```

```ts
// src/review.ts — production verified-review facade (history-free so PR runs never touch local disk).
export type ReviewOptions = VerifiedReviewHooks & {
  runId?: string
  limits?: ReviewLimits
  discovery?: DiscoveryPolicy
  model?: () => ModelConnection
  timing?: { kind: "standalone"; timeoutMs: number } | { kind: "shared"; budget: ExecutionBudget }
}
export async function runReview(input: ReviewInput, options: ReviewOptions = {}): Promise<ReviewRun> {
  // TODO Validate timing (default standalone 600_000 ms), invoke executeReview({ purpose: "verified-review", ... }).
  // TODO Never accepts eval-discovery-observation; never performs local-store or GitHub I/O.
  throw new Error("not implemented")
}
```

### 4.4 Concurrent runtime ownership (`src/runtime/contracts.ts`, `request-policy.ts`, `opencode-v227.ts`)

Standalone Pre-C5 optimization: a completed, validated discovery with zero
candidates starts no verification session or request. The worker records only
genuine sessions and their usage. The parent independently validates discovery,
rejects unexpected `verify` / `verify-*` sessions for empty discovery, and
constructs the empty verified checkpoint. Missing, failed, malformed, or timed-out
discovery cannot take this path. Nonempty verification batches, old rechecks,
deadlines, request/read budgets, and cleanup rules remain unchanged. Cleanup
failure retains the validated checkpoint and yields a red partial PR review.
Deterministic worker, parent, budget, report/history, PR, and eval tests establish
the contract; this change claims no live latency or usage improvement.

- **Closed worker wire contract (`src/runtime/contracts.ts`):** `workerInputSchema` is a discriminated union on `purpose: "verified-review" | "eval-discovery-observation"`, carrying `routing: modelRoutingSchema` and `discovery` job specs whose role enums and session key regex derive programmatically from `SPECIALISTS` (zero hand-coded role lists).
- **Per-session registration (`src/runtime/request-policy.ts`):** Remove the mutable `phase: () => PhaseState` closure. Expose `register(input: { sessionId: string; phase: PhaseState }): void` and reject any model request from an unregistered session before transmission. Registration is immutable and retained through late responses.
- **Shared host execution (`src/runtime/opencode-v227.ts`):**
  1. Register all distinct model IDs from `input.routing` under `providers[routing.discovery.providerId].models` in `OpenCode.create()`, and verify every configured model ID is `enabled: true` in `host.model.list()` during `prepare-init` (fail `model-config` if missing; never fall back).
  2. Open **one** host-level `SessionEventBus` subscribing to `["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.status"]`, demultiplexing wakeups by `event.data.sessionID` (verified in Prototype P1), backed by the existing 1 s `listMessages` backstop.
  3. Run specialist discovery sessions concurrently via `Promise.allSettled` (never fail-fast `Promise.all`) with:
     - a **discovery-group `AbortController`** (triggered by `SIGUSR2` / `discoveryEpochMs`) isolated from verification so a discovery timeout aborts only discovery sessions and still allows verification of completed peers when budget remains;
     - a **global `AbortController`** (triggered by `SIGINT` / `analysisStopEpochMs` or global 512 KiB `ReadBudget` exhaustion);
     - a **role-local `AbortController`** per specialist;
     - a **per-session `SessionRegistration[]`** array replacing the single `submission` scalar, preserving exactly-once `submitPromptExactlyOnce` recovery per session;
     - fatal errors (`model-auth`, `model-config`, `model-refusal`) aborting the discovery group immediately, while recoverable role failures (`timeout`, `budget-truncated`, `request-limit`, `invalid-output`) mark only that role `incomplete` so completed peers proceed to merge and verification (`status = "partial"`).
  4. Keep the single synchronous `createContextLimitsPlugin` arbiter (512 KiB total / 32 KiB per tool / 100 lines) with pending-read clearance scoped to `previous.sessionID === record.sessionID`. Record `discoveryReadBytes` and `verificationReadBytes` separately.
  5. Stamp `modelId` and `sessionRole` on every `PhaseResult`, and record both `wallMs` (elapsed wall time) and `sessionWorkMs` (sum of concurrent session durations; never reported as wall latency).

### 4.5 Local append-only JSONL store (`src/local-store.ts`)

```ts
// src/local-store.ts — private wire framing + public domain operations.
export type LocalRunId = string & { readonly __brand: "LocalRunId" }       // UUID v4
export type BatchId = string & { readonly __brand: "BatchId" }             // UUID v4
export type JudgementId = string & { readonly __brand: "JudgementId" }     // UUID v4
export type ObservationId = string & { readonly __brand: "ObservationId" } // 64-hex SHA-256
export type ContentDigest = string & { readonly __brand: "ContentDigest" } // 64-hex SHA-256

export type JournalScope =
  | { kind: "review" }
  | { kind: "eval"; batchId: BatchId }

export type StoreEvent =
  | { kind: "run-started"; runId: LocalRunId; at: string; repository: RepoIdentity; versions: VersionStamp }
  | { kind: "run-finished"; evidence: RunEvidence }                          // includes terminalFailure: "none" | "budget-truncated" | "run-failed"
  | { kind: "observation-run-finished"; evidence: ObservationRunEvidence }   // eval-only Arm A
  | { kind: "run-failed-before-snapshot"; evidence: EarlyRunFailure }
  | { kind: "batch-started"; batch: FrozenBatch }                            // seals schedule & denominators BEFORE model calls
  | { kind: "observation-intent"; batchId: BatchId; observationId: ObservationId; at: string }
  | { kind: "observation-finished"; observation: Observation }
  | { kind: "judgement"; judgement: HumanJudgement }                         // immutable predecessor-DAG revision
  | { kind: "batch-finished"; batchId: BatchId; at: string; status: "complete" | "partial" | "failed" | "interrupted" }
  | { kind: "acceptance-observed"; batchId: BatchId; truthDigest: ContentDigest; at: string }
  | { kind: "shard-sealed"; writerId: string; sequence: number; frames: number; bytes: number; firstAt: string | null; lastAt: string | null }

export type Journal = {
  append(event: StoreEvent): Promise<{ digest: ContentDigest; durability: "confirmed" }>
  close(): Promise<void> // appends a final fsynced shard-sealed frame before closing
}

export type PruneOptions = {
  olderThanDays?: number // default 90
  maxSizeBytes?: number  // default 200 * 1024 * 1024
  keepMin?: number       // default 20 (newest sealed review shards always preserved)
  apply?: boolean        // default false (dry-run reports storage summary + plan without deleting)
}
export type PruneReason = "age" | "size" | "orphan-unsealed"
export type PruneCandidate = {
  path: string; bytes: number; modifiedAt: string; reason: PruneReason; sealed: boolean
}
export type PrunePlan = {
  applied: boolean
  summary: {
    review: { shards: number; sealedShards: number; unsealedShards: number; bytes: number; oldestAt: string | null; newestAt: string | null }
    eval: { batches: number; shards: number; bytes: number }
  }
  plan: readonly PruneCandidate[]
  deleted: readonly string[]
  errors: readonly { path: string; code: string; message: string }[]
}

export async function resolveStoreLocation(input: {
  env: Readonly<Record<string, string | undefined>>
  forbiddenCheckouts: readonly string[]
}): Promise<StoreLocation> { /* TODO: reject symlinks, enclosing .git (dir OR file), forbidden checkouts, and mode & 0o077 !== 0 BEFORE mkdir. */ throw new Error("not implemented") }

export async function openJournal(input: {
  location: StoreLocation; scope: JournalScope; deadlineEpochMs: number; secrets: readonly string[]
}): Promise<Journal> { /* TODO: create journals/review/<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl or journals/eval/<batchId>/<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl via O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW (0600) in 0700 dir; dir fsync; single redaction floor; frame cap 4 MiB; fsync per frame; permanently close writer on uncertain append; append shard-sealed frame on close(). */ throw new Error("not implemented") }

export async function readHistory(input: {
  location: StoreLocation; query: HistoryQuery
}): Promise<HistorySnapshot> { /* TODO: for review queries with limit, scan journals/review/ filenames newest-first (lexicographical descending) and stop early once limit runs are assembled; for eval queries (batchId), scan only journals/eval/<batchId>/; ignore ONLY final unterminated fragment as incomplete-tail; quarantine damaged complete row + suffix of THAT shard while keeping healthy prefix & other shards; merge by semantic IDs; flag conflicts; compute stable snapshot digest. */ throw new Error("not implemented") }

export async function pruneReviewHistory(input: {
  location: StoreLocation; options?: PruneOptions
}): Promise<PrunePlan> { /* TODO: inspect journals/review/ and summarize journals/eval/ (read-only); select only sealed review shards (or crash-orphaned unsealed shards whose mtime exceeds 24h) matching olderThanDays OR maxSizeBytes (whichever triggers first), preserving at least keepMin newest sealed review shards; when apply === true, verify non-symlink containment strictly inside journals/review/, unlink whole shards (ENOENT-tolerant), and fsync journals/review/. Never touch journals/eval/. */ throw new Error("not implemented") }
```

- **Physical separation, chronological naming, and zero compaction overhead:**
  - `journals/review/` stores ephemeral local `review` shards; `journals/eval/<batchId>/` permanently isolates evaluation batches and human adjudications so `pruneReviewHistory` can never touch benchmark baselines (`O(1)` lookup by `batchId` during `eval report`/`eval compare`).
  - Chronological UTC prefixes (`<YYYYMMDDTHHMMSSZ>-<pid>-<writerId>.jsonl`) make filename order match creation order, letting `bun run history -- --limit N` stop early after `N` runs instead of parsing every shard on disk.
  - Because `shard-sealed` marks completed shards and deletion operates only on whole sealed (or >24h orphaned) files under `journals/review/`, active review/eval writers stay 100% lock-free. Monthly compaction (`history compact`) and silent background auto-GC are intentionally omitted from Segment 4 to keep crash recovery and test complexity small.
- **Shared redaction boundary (`src/redact.ts`):** `redactFloor` strips control and escape bytes (`[\x00-\x1f\x7f]`) first so control characters cannot split a secret across a pattern boundary. It then scrubs active runtime secrets (longest-first when provided), URL userinfo (`scheme://user:pass@`), `Bearer` and `Basic` headers, GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), `sk-*`, AWS `AKIA*`, and private-key headers. Three call sites share this function without coupling Actions PR runs to `src/local-store.ts`:
  1. `openJournal` (`src/local-store.ts`) runs `redactFloor` with active secrets before canonicalizing any JSONL frame, marks modified records `redacted: true` while keeping the unsanitized result digest, and fails unrepresentable secret hits with `secret-rejected`.
  2. `src/pr-review.ts` structurally scrubs coverage notes, stage errors, unknown-usage reasons, candidate and verification prose, recheck summaries and reasons, and feedback reasons before proposal and handoff assembly. Early failures use the same boundary with `GITHUB_TOKEN` and any loaded model key. Nonempty text stripped to empty becomes `[redacted]`. Citation excerpts remain exact snapshot bytes. Replay and handoff carry the same reviewed result. Replay work plans use the scrubbed feedback.
  3. `src/publish.ts` (`summarize`) and `src/comment.ts` (`sanitizeCommentText`) run `redactFloor` with fixed patterns only (no model key is present in `publish`) before rendering PR comments, blocking credential smuggling from a compromised `review` job or Artifact.
- **No `previousDigest` chain overhead:** Each frame carries `{ version: 1, writerId, sequence, operationId, event, digest }`. Sequence continuity + per-frame SHA-256 + damaged-complete-row quarantine protect against corruption without unnecessary hash-chain coupling.

### 4.6 Frozen evaluation, predecessor-DAG adjudication, and pure metrics (`src/eval.ts`, `src/eval-metrics.ts`)

```ts
// src/eval-metrics.ts — zero I/O, hand-recomputable, zero-denominator & pending-safe by type.
export type Ratio =
  | { kind: "value"; numerator: number; denominator: number; value: number; pending: 0 }
  | { kind: "na"; numerator: number; denominator: number; pending: number;
      reason: "zero-denominator" | "pending-adjudication" | "conflicting-adjudication" | "incomplete-evaluation" | "undecidable-adjudication" }

export type Distribution =
  | { kind: "empty" }
  | { kind: "observed"; count: number; min: number; median: number; max: number; values: readonly number[] }

export type Cost =
  | { kind: "known"; currency: "USD"; amount: number; priceDates: readonly string[] }
  | { kind: "unavailable"; reason: "missing-price" | "unknown-usage" }

export type MetricReport = {
  version: "metrics-v3"
  inputsDigest: ContentDigest
  counts: { scheduled: number; complete: number; partial: number; budgetTruncated: number; failed: number; skipped: number; unfinished: number }
  precision: Ratio
  recall: Ratio
  normalFalseAlertRate: Ratio
  truePositives: number; falsePositives: number; falseNegatives: number
  pendingKnownRoots: number; novelConfirmedRoots: number; undecidableClaims: number; repeatedFeedback: number
  falseKills: Ratio
  losses: {
    executionFailed: number      // hard failure (run-failed)
    budgetTruncated: number      // controlled budget/deadline truncation (budget-truncated)
    discoveryMiss: number
    candidateCap: number
    verificationReject: number
    verificationUnknown: number
    displayDedup: number
    publishCap: number
    pending: number
  }
  recheck: { persists: Ratio; addressed: Ratio; unknownShare: Ratio; unknownModel: number; unknownNotRun: number }
  duration: { wallMs: Distribution; sessionWorkMs: Distribution; stages: readonly { stage: string; distribution: Distribution }[] }
  tokens: { settledInput: number; settledOutput: number; unknownRuns: number; byModel: Readonly<Record<string, { input: number; output: number }>>; spread: Distribution }
  cost: Cost
}
```

*Unconstructable states:*
- `Ratio` with `kind: "value"` fixes `pending: 0` and requires `denominator > 0`; a zero denominator or any pending/conflicting adjudication can only construct `kind: "na"`, making `NaN`, fake `0`, or premature promotion unrepresentable.
- `FrozenBatch` seals `schedule` (every planned `(caseId, repeat, arm)`) and `provenance` (including `gitRevision` and `dirtyWorktree: boolean`) before the first model call. Unstarted, crashed, `failed`, and `budget-truncated` slots stay in `counts` and known-defect recall denominators.
- `compareMetrics` rejects dirty-worktree batches, mismatched experiments or budget policies, and changes to more than one factor. Every decision reports `changedFactors` in the order `code`, `discovery-prompt`, `verification-prompt`, `routing`, `discovery-policy`. Discovery-template and specialist-registry changes count as one discovery-prompt factor because the discovery digest includes the registry. Zero-factor self-comparisons and same-batch Control B projections retain the existing quality and resource gates. These checks use frozen-batch schema version 3 without changing stored records.
- `HumanJudgement` binds to `(batchId, observationId, observationDigest)` and declares explicit `predecessors: JudgementId[]`. Concurrent unmerged tips produce `reason: "conflicting-adjudication"` (`Ratio.kind === "na"`) until an explicit merge judgement names every conflicting tip — never silent timestamp last-writer-wins.
- A novel confirmed defect (`knownInFrozenTruth: false`) counts in precision once adjudicated, but never retroactively mutates the batch's frozen recall denominator; updating truth labels creates a new truth digest and new batch.
- Paired Control A records one physical discovery cost and separate logical arm costs (`discovery + armWork`); it never sums two logical costs into the physical bill.

### 4.6.1 Pre-C5 hardening (metrics v2 and decoupled history wire schema)

The inherited C4 journals and input digests remain immutable. New reports use
`metrics-v2`; the persisted wire version remains 1. `src/history-wire.ts`
isolates the single current persisted storage schema from live in-memory
domain schemas. It applies no defaults or value transforms before digest
checks. Missing optional fields stay absent when frame, observation, and
metric input hashes are checked.

When a persisted format evolves, update its single current schema directly
and bump its version number. Fail closed on unsupported stored versions.
Do not maintain multi-version compatibility decoders or converters. Git
commits and frozen reports keep past development batches reproducible.

Metrics retain every frozen slot. An unfinished or non-complete normal slot
cannot confirm a zero-alert pass. Unadjudicated and conflicting claims count
as pending; an explicit undecidable tip is counted separately and makes affected
quality ratios unavailable. Non-displayed undecidable claims do not make a
normal change pending. Incomplete execution or unknown logical/physical usage
blocks promotion, and incomplete usage cannot produce a settled total cost.
Comparison identity includes case, family, repeat, arm, normal classification,
base/head commits, and roots. Both batches must carry identical preregistered
rules. Promotion requires no new high-impact miss and no recall, precision, or
normal-alert regression, plus the frozen latency/token limits. Strict quality
gain qualifies; with a zero precision threshold, tied quality can also qualify
through strictly lower latency or tokens. An empty normal suite is neutral.

The evaluation controller validates the whole judgement DAG, then appends new
nodes in predecessor order. Each persisted prefix is readable after a crash;
replaying the same input appends only missing nodes. Tests inject failure after
every proper prefix of reversed chains and diamond merges.

`eval preflight --suite dev|acceptance --config <path> --out <new-directory>`
(with optional family/case selection) validates store admission, a new output
path with an existing parent outside checkouts, config/catalog selection,
credential configuration, and dated price coverage. Missing price coverage is
reported explicitly as tokens-only. It never opens labels, creates directories,
records acceptance observation, or calls a model. `eval pending --batch <uuid>`
returns each unadjudicated/conflicting claim with exact observation digest,
current tip IDs, candidate, slot identity, and display state. Both commands are
read-only and fail with exit 1 on invalid input.

Local review history reserves 30 seconds beyond the 600-second review budget
for terminal evidence and sealing. No model budget changes.
Permission admission remains fail-closed and reports the offending path, octal
mode, and private-directory override. Normal classification derives from truth
roots rather than snapshot kind; fixed/normal snapshots may carry explicitly
known roots without changing existing truth bytes or digests. Both Control A
arms retain duplicate/cap dispositions, and B-arm evidence includes scrubbed
cleanup, submission, and request diagnostics within the journal frame cap.

Deterministic evidence lives in the metrics, evaluation, CLI, history, contract,
and Java-fixture tests, followed by `bun run typecheck` and `bun run verify`.
Separate read-only reports against the archived C4 store must preserve both
recorded input digests and zero pending adjudications. No live model evidence
is required for this hardening checkpoint.

### 4.7 PR triggers, `/ai-review` authorization, and `CommentState` v3 churn guardrail (`src/pr-contracts.ts`, `src/feedback.ts`, `src/state.ts`, `src/churn-guard.ts`)

Action admission and the review child share the original command start. The
controller stamps `REVIEW_ACTION_STARTED_AT`; the child can only subtract its
elapsed time from the fixed 600-second budget. Admission consumes the same
60-second preparation reservation. Neither model deadlines nor request limits
are extended. Failed comment admission defaults to `ignore`; failed automatic
admission defaults to `pause`, so a preflight failure cannot invoke the writer.


Because the product is unreleased, contracts evolve directly with strict fail-closed validation on mismatched `schemaVersion` values rather than keeping workarounds around `schemaVersion: 2`:

```ts
// src/pr-contracts.ts — direct trigger update (drops "edited", adds "comment").
export const triggerSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pull-request"), action: z.enum(["opened", "synchronize", "reopened", "ready_for_review"]) }),
  z.strictObject({ kind: z.literal("comment"), commentId: commentIdSchema }),
  z.strictObject({ kind: z.literal("manual") }),
  z.strictObject({ kind: z.literal("local") }),
])

// src/feedback.ts — shared single-line review trigger command predicate.
// Exact trimmed grammar: "/ai-review" or "/ai-review run".
// collectFeedback skips matching comments so active trigger comments never emit false feedback rejections.
export function isReviewTriggerCommand(body: string): boolean {
  return /^\/ai-review(?:[ \t]+run)?$/u.test(body.trim())
}
```

```ts
// src/state.ts — CommentState schemaVersion: 3 adds one bounded counter.
export const commentStateObjectSchema = z.strictObject({
  schemaVersion: z.literal(3),
  identity: identitySchema,
  ...stateFields,
  consecutiveUnconvergedAutoRuns: z.int().nonnegative(),
  lastReport: reportSummarySchema.nullable(),
  lastAttempt: lastAttemptSchema,
  duplicateCommentIds: z.array(commentIdSchema).max(20),
  additionalDuplicateCount: z.int().nonnegative(),
})
```

```ts
// src/churn-guard.ts — pure admission & state-counter transitions (zero Actions API calls, zero comment writes on pause/ignore).
export type AdmissionDecision =
  | { kind: "admit"; basis: "active-trigger" | "same-run-rerun" | "no-prior-limit" | "allowance"; used: number; totalAllowed: number }
  | { kind: "pause"; reason: "quota-reached"; used: number; totalAllowed: number }
  | { kind: "ignore"; reason: "not-pr-comment" | "bot-author" | "command-mismatch" | "unauthorized-actor"; used: number; totalAllowed: number }

export function decideAutomaticAdmission(input: {
  trigger: Trigger
  attempt: number
  followUpLimit: number
  previousComment: CommentObservation
}): AdmissionDecision {
  // TODO 1. Active triggers ("manual" from workflow_dispatch or "comment" from authorized /ai-review) -> admit ("active-trigger").
  // TODO 2. Same-run rerun (attempt > 1) -> admit ("same-run-rerun").
  // TODO 3. If previousComment.kind !== "valid" (absent or damaged) -> admit ("no-prior-limit", fail-open so initial/recovery runs proceed).
  // TODO 4. used = previousComment.state.consecutiveUnconvergedAutoRuns, totalAllowed = followUpLimit + 1.
  // TODO 5. Only synchronize pauses. Initial opened/reopened/ready events admit.
  // TODO 6. If used >= totalAllowed -> pause ("quota-reached"): zero Git fetch, zero model calls, zero comment writes.
  // TODO 7. Otherwise -> admit ("allowance").
  throw new Error("not implemented")
}

export function nextUnconvergedAutoRuns(input: {
  priorCount: number
  trigger: Trigger
  resultStatus: "complete" | "partial" | "failed" | "skipped"
  openFindingCount: number
  sameRun: boolean
}): number {
  // TODO 1. Converged complete report (resultStatus === "complete" && openFindingCount === 0) -> 0.
  // TODO 2. Skipped runs and same-workflow reruns retain priorCount.
  // TODO 3. Other non-converged automatic pull-request runs increment priorCount.
  // TODO 4. Non-converged active trigger (comment / manual) -> priorCount unchanged (never silently re-enables push churn).
  throw new Error("not implemented")
}
```

**Why this removes Segment 3/4 friction while keeping zero-write pauses:**
1. Mode 1 default `examples/caller.yml` (`opened`, `reopened`, `ready_for_review` + `/ai-review` + `workflow_dispatch`) never suffers push churn by default; repositories that opt into `synchronize` get exact consecutive unconverged push counting directly from `CommentState` (`schemaVersion: 3`), eliminating GitHub Actions workflow-history API polling and pagination.
2. Every nonzero published counter includes its value and explains the caller-configured automatic allowance and the active `/ai-review` / `workflow_dispatch` recovery commands. The comment does not persist a second copy of the caller limit. Subsequent paused pushes read that existing comment during `review`, emit `admission = "pause"`, write only an Actions job summary notice, skip `publish`, and perform **zero** comment mutations.
3. For `issue_comment` triggers, `src/github.ts` + `src/action-entry.ts` validate `issue.pull_request != null`, `user.type !== "Bot"`, exact `isReviewTriggerCommand(body)`, and `readEffectivePermission` (`write` | `admin`) in the controller before Git fetch or model calls, mapping non-matching or unauthorized events cleanly to `admission = "ignore"` with zero comment writes. `skipReasonSchema` stays untouched (`["draft", "closed", "fork", "no-changes"]`).

---

## 5. Failure, partial, skipped, recovery, crash, and idempotency matrix

| Side effect / boundary | Normal / partial / skip | Failure or crash mid-operation | Recovery and idempotency |
| --- | --- | --- | --- |
| **Store root admission** (`resolveStoreLocation`) | Validates external path (`0700`), rejects symlinks, `.git` (dir or file), and forbidden checkouts before `mkdir`. | Unsafe path or `0755` permissions fails immediately before model work with exit `1`. | Re-checked on every invocation; never `chmod`s arbitrary user trees or writes inside checkouts. |
| **Per-writer JSONL append** (`Journal.append` / `close`) | One canonical frame + `\n`, `fsync`, dir `fsync` on new inode; `close()` appends `shard-sealed`. | Short write loops; failed/uncertain `fsync` permanently closes this writer (`runDir` replay survives; CLI exits `1`). `SIGKILL` leaves at most one unterminated trailing line in that dead shard. | Never appends behind an uncertain tail. Next invocation creates a new writer UUID inode. Reader drops only an unterminated EOF fragment (`incomplete-tail`); a damaged complete row quarantines only that shard's suffix while healthy prefixes and other shards remain readable. |
| **Review shard pruning** (`pruneReviewHistory`) | Dry-run by default reports `review` + `eval` summaries and plan; `--apply` unlinks eligible sealed (or >24h orphan-unsealed) shards strictly inside `journals/review/` while preserving newest `keepMin` (default 20). | Symlink/traversal escape, unsealed recent shard, or unlink error fails/reports explicitly without touching `journals/eval/`. | `ENOENT`-tolerant unlink + directory `fsync` keeps repeated `prune --apply` runs idempotent; `journals/eval/<batchId>/` is structurally isolated and untouched. |
| **Eval batch freeze & execution** (`runEvaluation`) | Freezes schedule + `dirtyWorktree` + `acceptance-observed` before first model call; runs trials sequentially, alternating arm order by repeat. | Model/budget failure records `failed` or `budget-truncated` observation and continues remaining slots; crash leaves unexecuted slots `unfinished` inside denominator. | Never overwrites existing `--out` (`EEXIST`). Re-running creates a new `batchId`. `eval report` / `eval compare` reconstruct views purely from durable journals after scratch deletion. |
| **Human adjudication** (`adjudicateEvaluation`) | Validates observation digest and predecessor IDs; appends immutable revision to fresh journal; exports updated `judgements.jsonl`/`metrics.json`/`summary.md` via temp+rename. | Duplicate identical decision ID/content is an idempotent no-op; conflicting reuse or invalid reference exits `1`. | Concurrent unmerged branches surface `conflicting-adjudication` (`N/A`) until an explicit merge judgement names all conflicting tips. |
| **Concurrent specialist discovery** (`opencode-v227.ts`) | All 3 specialists complete → merged deterministically (cap 8) → verified in sequential batches of ≤4 (90 s each). | Recoverable role failure (`timeout`, `budget-truncated`, `request-limit`, `invalid-output`) retains completed peers and proceeds to verification (`status = "partial"`). Fatal error (`model-auth`, `model-config`, `model-refusal`) aborts discovery group immediately (`status = "failed"`). | Discovery-group abort (`SIGUSR2`) never poisons verification's `AbortSignal`. Global 512 KiB read exhaustion interrupts all active sessions without exceeding 512 KiB / 32 KiB. Canonical registry + round-robin merge makes candidate admission invariant to async finish order. |
| **PR triggers & churn guardrail** (`churn-guard.ts` + workflow) | Mode 1 runs on `opened`, `reopened`, `ready_for_review`, authorized `/ai-review`, or `workflow_dispatch`; opt-in `synchronize` runs admit via `CommentState` v3 (`consecutiveUnconvergedAutoRuns`). Paused or ignored runs emit `admission=pause` \| `ignore` before fetch/model, write summary notice, and make **zero** comment writes. | Damaged/missing PR comment fails open (`no-prior-limit`) so recovery proceeds; unauthorized or non-command `issue_comment` resolves cleanly to `ignore` with exit `0` and zero side effects. | Repeating a paused push is harmless (zero comment writes). Active `/ai-review` and `workflow_dispatch` triggers always bypass pause; same-run retries (`attempt > 1`) never double-count; converged complete reports reset `consecutiveUnconvergedAutoRuns` to `0`. |

---

## 6. Security, secret handling, and invariant ownership

| Invariant | Owner | Enforcement | Executable check |
| --- | --- | --- | --- |
| Local history lives outside target checkouts (`0700`/`0600`), and `journals/eval/` is protected from pruning | `src/local-store.ts` | Ancestry walk for `.git` (dir and file), symlink check, `O_CREAT\|O_EXCL\|O_NOFOLLOW`, post-stat `(mode & 0o077) === 0` before `mkdir`, physical separation into `journals/review/` vs `journals/eval/<batchId>/`, and `pruneReviewHistory` symlink/containment guard touching only sealed `journals/review/` shards (or >24h orphans). | `src/local-store.test.ts`: worktree `.git` file, symlinked XDG, nested repo, product checkout, `0755` dir rejected; `prune` dry-run/apply preserves `keepMin`, unsealed active shards, and all `journals/eval/` shards. |
| Zero secrets in JSONL journals, handoff artifacts, PR comments, exports, errors, or `publish` job | `src/redact.ts` + `src/local-store.ts` + `src/pr-review.ts` + `src/publish.ts` + `src/comment.ts` + `src/action-entry.ts` | Every durable or published output calls `src/redact.ts` (`openJournal` for JSONL frames, `pr-review.ts` before `buildStateProposal` and handoff write, and pattern-only redaction in `publish.ts` and `comment.ts`). `publish` mode strips all model keys and receives no model routing inputs. | `src/redact.test.ts`, `src/local-store.test.ts`, `src/handoff.test.ts`, and `src/comment.test.ts`: control-byte-spliced `ghp_`, `sk-`, `AKIA*`, URL userinfo, and active keys are scrubbed or rejected across journals, handoff packages, and rendered PR comments. |
| Truth labels and Java assertions never enter target repos, `material/`, prompts, or model requests | `src/fixtures/java-eval.ts` + `src/eval.ts` | Allowlisted business-file copy only; external `evals/assertions/` and `evals/labels/{dev,acceptance}/`. | `src/eval.test.ts`: label sentinels absent from `material/`, `prompts.json`, and loopback HTTP request bodies; symlink/traversal reads denied. |
| Production paths cannot bypass independent verification | `scripts/check-boundaries.ts` + `src/review-engine.ts` + `src/handoff.ts` | Build-time import-graph failure on `typecheck`, closed `purpose` union, incompatible `EngineOutcome`, runtime handoff admission rejecting observation JSON. | `scripts/check-boundaries.test.ts` + `src/eval.test.ts`: forbidden static/dynamic/non-literal imports fail `typecheck`; handoff rejects Arm A JSON. |
| Concurrent sessions respect 600 s, 512 KiB / 32 KiB reads, 256 requests, and per-session submission | `src/runtime/{opencode-v227,request-policy,context-limits,review-output}.ts` | Explicit `RequestPolicy.register`, isolated discovery `AbortController`, synchronous `ReadBudget` hook, per-session `SessionRegistration`. | `src/runtime/scripted-provider.test.ts` + `verify-request-policy` model check with interleaved sessions. |
| `/ai-review` comment trigger authorization & bare-repo safety | `src/github.ts` + `src/action-entry.ts` + `src/feedback.ts` | Enforce PR-only (`issue.pull_request != null`), non-Bot, exact `isReviewTriggerCommand` grammar, and `readEffectivePermission` (`write` \| `admin`); bare-repo `git cat-file` never executes PR code; `collectFeedback` exempts `isReviewTriggerCommand`. | `src/github.test.ts` + `src/feedback.test.ts` + `src/action-entry.test.ts`: issue comments, bots, `read`/`triage` actors, and malformed commands resolve to `ignore` with zero model calls; `/ai-review` causes zero feedback rejections. |
| `CommentState` v3 strict schema validation & zero comment writes on pause/ignore | `src/state.ts` + `src/churn-guard.ts` + `.github/workflows/review.yml` | Strict `schemaVersion: 3` validation (`consecutiveUnconvergedAutoRuns`, updated `triggerSchema`), fail-closed rejection on unsupported versions with zero pre-release compat shims; paused/ignored runs skip `publish`. | `src/churn-guard.test.ts` + `src/state.test.ts` + `src/comment.test.ts` + `scripts/workflows.test.ts`. |
| Metrics never drop failed/budget/unfinished slots or fabricate costs/ratios | `src/eval-metrics.ts` | Frozen schedule denominator, `budgetTruncated` vs `executionFailed` split, `Ratio` union (`pending: 0` on `value`), strict `lookupModelPrice`. | `src/eval-metrics.test.ts`: hand-calculated golden vectors (failures, budget truncation, `unknown`, duplicates, pending/conflicting DAG tips, zero denominators, missing prices). |
| Acceptance observation honesty | `src/eval.ts` + `src/local-store.ts` | Commits `acceptance-observed` event durably **before** opening acceptance labels or starting models. | `src/eval.test.ts`: crash after marker still stamps subsequent runs `previously-observed`. |

---

## 7. Fixed 8-family / 24-snapshot Java evaluation suite

Four `dev` families and four structurally distinct `acceptance` families cover all four required defect categories (`cross-file-null`, `condition-branch`, `return-field-compat`, `computed-result`). Each family generates three review snapshots: `base → defect`, `base → normal`, and **`defect → fix`** (so the fix snapshot reviews an actual code diff rather than an empty base-to-base diff). All Git commits use fixed timestamps (`2001-01-01T00:00:00Z`) for reproducible SHAs on macOS and `ubuntu-24.04`.

| Suite | Family ID | Category | Defect (`base → defect`, `high-functional`) | Normal (`base → normal`, 0 defects) | Fix (`defect → fix`, 0 defects) |
| --- | --- | --- | --- | --- | --- |
| `dev` | `dev-null` | Cross-file `null` | `OrderService.findOrders` returns `null` for missing customer; `OrderSummary.itemCount` iterates unguarded (NPE). (Reuses S1 business bug with oracle externalized to `evals/assertions/`.) | `OrderService` returns `null` and `OrderSummary` adds null guard returning `0`. | `OrderService` restored to `List.of()`. |
| `dev` | `dev-branch` | Condition branch | `EligibilityChecker` changes `isActive() && totalCents >= 10_000` to `\|\|`, granting discount to inactive priority account. | Equivalent early-return guard helper preserving conjunction. | Restores `&&` conjunction. |
| `dev` | `dev-compat` | Return-field compat | `InvoiceSerializer` renames `"totalCents"` → `"amountCents"`; `BillingExporter` throws on missing field. | Adds optional `"issuedAtEpochSec"` while keeping `"totalCents"`. | Restores `"totalCents"`. |
| `dev` | `dev-computed` | Computed result | `ProrationCalculator` switches to `(usedDays / totalDays) * monthlyCents` (integer division truncates to `0`). | Widens intermediate to `(long) monthlyCents * usedDays / totalDays`. | Restores multiply-before-divide. |
| `acceptance` | `acc-null` | Cross-file `null` | `CarrierLookup.findManifest` returns `Map.get(code)` (`null`); `DispatchPrinter` dereferences `weightGrams()`. | `DispatchPrinter` guards `null` returning `"UNKNOWN:0g"`. | `CarrierLookup` uses `getOrDefault(code, Manifest.EMPTY)`. |
| `acceptance` | `acc-branch` | Condition branch | `QuotaGate.canUpload` checks `burstAllowance` before `isSuspended()`, permitting suspended tenant upload. | Extracts `exceedsQuota(...)` while keeping `isSuspended()` first. | Moves `isSuspended()` check back to entry. |
| `acceptance` | `acc-compat` | Return-field compat | `WebhookEventFormatter` emits `status.name()` (`"SETTLED"`) instead of `"settled"`; `PartnerSink` drops event. | Adds `"schema": "v1"` header while keeping lowercase `wireName()`. | Restores `status.wireName()`. |
| `acceptance` | `acc-computed` | Computed result | `FeeLedger.netSettlementCents` wraps entry cents in `Math.abs(...)`, converting refunds into revenue. | Refactors loop to `stream().mapToLong(Entry::cents).sum()`. | Removes `Math.abs(...)`. |

**Isolation & separation rules:**
- `evals/cases.json` enforces unique case IDs and rejects any `familyId` or `leakageGroup` that crosses `dev` and `acceptance`.
- `evals/labels/dev/` and `evals/labels/acceptance/` are separate directories; `evals/assertions/` compiles externally against each checked-out snapshot so test files never enter model `material/`.
- Engineering regressions (`fixtures/java-review`, `fixtures/java-lifecycle`, S2 publish/failure, S3 recheck/feedback, S4 store/churn) stay in `evals/engineering.json` and `bun run verify`, strictly separated from the 24-snapshot quality statistics.

---

## 8. Design rationale, rejected alternatives, and accepted tradeoffs

### 8.1 Design rationale

The Segment 4 architecture rests on direct checks of `ai-code-review`, `@opencode/sdk@2.2.7`, `opensre`, `open-code-review`, `openai/codex-action`, and Cloudflare's GitLab CI OpenCode reviewer:

1. **Two-job asset separation and Artifact handoff (`.github/workflows/review.yml`, `src/handoff.ts`, `src/redact.ts`).** On GitHub Actions without a backend, `GITHUB_TOKEN` permissions apply per job. Separating `review` (`pull-requests: read`, holds `model-api-key` and all model routing inputs) from `publish` (`pull-requests: write`, holds no model key or routing inputs, runs on a fresh runner) keeps write authority away from the OpenCode runtime, prevents same-runner tampering of later steps (the same risk cited by `openai/codex-action`), and lets `publish` post a bounded failure note if `review` crashes before upload. This is asset separation for agent compromise, not GitHub's fork-PR `workflow_run` defense, because this product skips forks and reads PR objects with bare-repo `git cat-file` without executing PR code. Handoff stays on Artifacts (up to 512 KiB) instead of job outputs so large structured payloads cannot hit the Linux 128 KiB `MAX_ARG_STRLEN` (`E2BIG`) limit and so publish failures leave downloadable evidence. Shared `src/redact.ts` scrubbing on both handoff serialization and comment rendering blocks credential smuggling through finding prose.
2. **Physical store separation and lock-free shards (`src/local-store.ts`).** Putting ephemeral local reviews in `journals/review/` and pinned evaluation batches in `journals/eval/<batchId>/` keeps `history prune` away from frozen baselines and gives `eval report` and `eval compare` direct directory lookup by `batchId`. Chronological UTC prefixes let `bun run history -- --limit N` scan newest-first and stop after `N` runs without SQLite or an index file. Whole-file unlink on sealed shards (and orphans older than 24 hours) keeps concurrent writers lock-free.
3. **Single-provider tiered routing (`src/model-routing.ts`).** Both `opensre` and `open-code-review` keep one active provider and endpoint per run. Segment 4 preserves that single-credential, single-egress boundary by adding only non-secret `REVIEW_VERIFICATION_MODEL_ID` on the same provider, endpoint, and key. Per-phase `ModelRouteTarget` records leave room for future multi-endpoint expansion, while OpenAI-compatible gateways (OpenRouter or LiteLLM) already support cross-vendor mixes under one key. The routing contract is direction-neutral: experiments can test either a cheaper verification model or a stronger verification model (Cloudflare's coordinator pattern).
4. **Mode 1 PR triggers and `CommentState` v3 (`src/churn-guard.ts`, `src/state.ts`, `src/feedback.ts`).** Defaulting `examples/caller.yml` to `opened`, `reopened`, and `ready_for_review`, plus authorized `/ai-review` (`issue_comment`) and `workflow_dispatch`, avoids spending caller tokens on title edits (`edited`) and repeated work-in-progress pushes (`synchronize`). Because the product is unreleased (`PLAN.md`), `CommentState` moves directly to `schemaVersion: 3` with `consecutiveUnconvergedAutoRuns`, and `triggerSchema` adds `comment` and drops `edited`. Opt-in `synchronize` repositories read that counter directly without polling Actions workflow history and pause with zero comment writes.
5. **Structural Control A and Control B boundaries (`src/review-engine.ts`, `src/orchestration.ts`, `src/eval-metrics.ts`).** Build-enforced import checks (`scripts/check-boundaries.ts`), closed worker `purpose` unions, and runtime handoff rejection block unverified results from reaching production publication. Classifying `lite` changes as monolithic keeps 1-file and 2-file diffs from dropping a concern, while `forced-specialists` isolates 3-specialist concurrency on the 24-snapshot Java suite under the shared 600 s, 512 KiB, and 256-request caps. Predecessor-DAG adjudications report `N/A` on unmerged concurrent tips instead of overwriting by timestamp, and splitting `budget-truncated` from `run-failed` keeps stage losses explicit.

### 8.2 Rejected alternatives

1. **Merging `review` and `publish` into one job, or replacing the handoff Artifact with job outputs.** Rejected because one job places `pull-requests: write` and the agent runtime on the same runner (unlike Cloudflare's internal GitLab, Vault, and AI Gateway environment or `open-code-review`'s step-level env split) and drops crash-isolated failure notes. Job outputs risk Linux `MAX_ARG_STRLEN` (`E2BIG`) on 512 KiB handoffs and omit downloadable publish-failure artifacts.
2. **Passing `verification-model-id` alone to `publish` for routing parity.** Rejected because `publish` receives none of `model-provider-id`, `model-base-url`, or `model-id`. Checking one routing field out of four adds cross-job coupling without complete verification. `publish` validates `manifest.routing` schema validity and equality with `fingerprintInput.routing`.
3. **Single shared `runs.jsonl` with advisory locks.** Rejected because stale-lock recovery, cross-platform lock behavior, and torn-line repair add failure modes to every append. Per-writer shards avoid locks.
4. **Querying GitHub Actions workflow history around a frozen `CommentState` v2.** Rejected because the product is unreleased (`PLAN.md:116-123`). Storing `consecutiveUnconvergedAutoRuns` in `CommentState` (`schemaVersion: 3`) avoids Actions API pagination and 90-day run-history expiration while keeping zero-write pauses.
5. **Default `synchronize` and `edited` triggers without an in-PR command.** Rejected because `edited` fires on non-code text changes, default `synchronize` spends caller tokens on work-in-progress commits, and `workflow_dispatch` alone makes manual reruns slower to invoke.
6. **Model-driven change-scope classifier.** Rejected because it spends part of the 600 s and 256-request budgets, makes Control B non-repeatable across repeats, and risks downgrading a 1-line defect to `trivial`.
7. **Boolean `--skip-verification` flag or production-exported unverified runner.** Rejected because a flag makes accidental production bypass easy. Build-enforced import boundaries, closed `purpose` unions, and handoff rejection enforce the split structurally.
8. **Cross-provider dual-key routing, pre-release schema shims, monthly compaction, and pre-emptive prompt rewrites.** Deferred or rejected for Segment 4 scope. Cross-provider keys double credential masking and failure paths while gateways already cover cross-vendor mixes under one key. Unreleased schemas fail closed instead of carrying migration shims. Chronological early-stop reads and `history prune` bound storage without compaction locks. Verification prompt rewrites wait for measured Control A evidence per `PLAN.md` step 5.

### 8.3 Accepted tradeoffs

- Retaining two jobs and Artifact handoff adds about 20 seconds of end-to-end latency for the second runner and limits PR updates to a single comment write at the end (no mid-run progress comments). Because `PLAN.md:519` binds publication to `github.run_attempt`, "Re-run failed jobs" on `publish` cannot reuse a prior attempt's artifact to skip model calls. The two-job split also does not stop direct network exfiltration of `model-api-key` from `review` and does not substitute for a `workflow_run` boundary if fork PRs are ever supported.
- Scanning newest-first `.jsonl` shards trades linear scan up to `--limit` for lock-free multi-process writes on >4 KiB records, crash isolation, and zero SQLite or compaction daemon code.
- Same-provider, same-endpoint tiered routing keeps one credential and egress boundary in Segment 4, relying on OpenAI-compatible gateways for cross-vendor setups.
- Predecessor-DAG adjudication returns `N/A` on unmerged concurrent tips instead of picking a winner by wall-clock timestamp.
- Evolving `CommentState` directly to `schemaVersion: 3` rejects older unreleased comments instead of maintaining pre-release converters.
- Monolithic discovery and the primary model remain the defaults whenever Control B or tiered routing fails to beat the baseline under the preregistered rules.

---

## 9. Pre-implementation prototype results (P1–P12)

Prototype gates P1–P3, P5, P8–P12 were executed in disposable scratch scripts outside the repository against pinned Bun `1.4.4`, `@opencode/sdk@2.2.7`, and macOS APFS and remain directly valid. Gates P4, P6 (S2 comment fallback portion), and P7 are recorded as **Superseded** by the redesigned Segment 4 contracts and are replaced by deterministic verification in C5/C7.

| Gate | Question tested | Result | Measured evidence & architectural impact |
| --- | --- | --- | --- |
| **P1** | Can one `@opencode/sdk@2.2.7` host run 3 concurrent sessions with exact `tool_choice`, token settlement, and bounded `host.close()`? | **PASS** *(with key SDK discovery)* | 3 concurrent sessions (`SPEC_FAST`, `SPEC_MED`, `SPEC_SLOW_ABORT`) completed in `940 ms`; per-session `tool_choice` transitioned `required → none` independently; tokens settled exact to the token (`283/38`, `251/35`, `363/47`); `host.close()` took `15–18 ms`. **Key discovery:** SDK `2.2.7` emits `session.execution.started`, `session.step.ended`, and `session.execution.succeeded` (each carrying `data.sessionID`), NOT `session.status`. The shared `SessionEventBus` must subscribe to `session.execution.*` + `session.status` alongside the 1 s `listMessages` backstop. |
| **P2** | Do role-local aborts preserve peers/verification, and does shared `ReadBudget` enforce 512 KiB / 32 KiB with zero overshoot under concurrent `read` completions? | **PASS** | Role-local abort at `600 ms` stopped only `SPEC_SLOW_ABORT`, while `SPEC_FAST`, `SPEC_MED`, and subsequent `VERIFY_FAST_MODEL` on the same host all succeeded. Under a tight `10,000 B` total / `4,000 B` per-tool cap with 3 concurrent 20 KiB readers (on `realpath(material)`), delivered bytes were `3,953 + 3,953 + 2,009 = 9,915 B <= 10,000 B` (max single tool `3,953 B <= 4,000 B`), `onExhausted` fired once and cleanly interrupted all 3 sessions. **Impact:** Keep the single shared 512 KiB cap for Control B; log `discoveryReadBytes` vs `verificationReadBytes` without per-specialist soft quotas. |
| **P3** | Does one host register two model IDs under one provider, list both enabled, and route requests per phase? | **PASS** | `host.model.list()` returned `primary-model` (`enabled: true`) and `fast-verifier` (`enabled: true`). Wire trace confirmed discovery sessions sent `"model": "primary-model"` and verification sent `"model": "fast-verifier"`; missing model IDs fail init cleanly. |
| **P4** | Do real GitHub Actions API payloads for `workflow_call` and multi-push `pull_request` runs expose `workflow_id` and `pull_requests[]` across older SHAs? | **SUPERSEDED** *(originally PASS)* | Measured payload data (`PulseInjector/java-review` `44999307280`, `oven-sh/bun` `76018614`) proved `workflow_id` and `pull_requests[]`, but Actions workflow-history querying is no longer used once the churn guard reads `CommentState` (`schemaVersion: 3`) directly. |
| **P5** | Do `O_CREAT\|O_EXCL\|O_NOFOLLOW`, `0600`, directory `fsync`, multi-process >8 KiB writers, `SIGKILL`, and damaged-complete-row quarantine work on Bun 1.4.4 / macOS APFS? | **PASS** | `O_EXCL` rejected reuse (`EEXIST`), `O_NOFOLLOW` rejected symlinks, directory `fsync` succeeded (`dirFsyncOk: true`). 8 concurrent Bun child processes writing >9 KiB frames (1 killed via `SIGKILL` mid-line, exit `137`) + 1 injected damaged complete mid-file line recovered **39/39** valid frames (`allModes0600: true`), diagnosed 1 `incomplete-tail`, and quarantined only the 1 trailing line after the damaged complete row while all other 8 shards remained readable. *(Linux `ext4` parity will also be verified in CI on `ubuntu-24.04` during C1.)* |
| **P6** | Does `productSourceDigest` change with `src/` edits, and does a v2 fingerprint remain key-invariant? | **PASS** *(legacy S2 compat superseded)* | Confirmed `hashProductSources()` emits a 64-hex digest sensitive to any `src/` edit and key-only/trailing-slash differences produce identical fingerprints. Legacy `schemaVersion: 2` comment migration is superseded by direct unreleased evolution to `CommentState` `schemaVersion: 3`. |
| **P7** | Does an Actions-history convergence-anchor churn guard pause at `1 + N`? | **SUPERSEDED** | Originally replayed the Actions-history guard; superseded by direct `CommentState` (`schemaVersion: 3`) `consecutiveUnconvergedAutoRuns` counting and `/ai-review` active-trigger admission verified in C7. |
| **P8** | Does shared `selectDisplayCandidates` match `deriveKeepPublication` identically without constructing a `keep` verification? | **PASS** | Identical displayed IDs (`C-1, C-3, C-4, C-5, C-6`), duplicate IDs (`C-2`), and capped IDs (`C-7`) across both paths, with zero `Verification` objects constructed for Arm A. |
| **P9** | Can `Bun.Transpiler.scanImports()` enforce static and dynamic import boundaries fast enough for `bun run typecheck`? | **PASS** *(with dynamic-expr guard)* | Scanned all 49 production `.ts` files (276 imports) in **6.69 ms**, catching static `import`, `export * from`, literal `await import("...")`, and JSON imports. **Discovery:** `scanImports` does not emit specifiers for non-literal dynamic `import("./" + x)`, so `scripts/check-boundaries.ts` must also reject non-literal `import(...)` expressions in production files. |
| **P10** | How does deterministic tiering classify all 24 planned Java snapshots? | **PASS** | `0/24` defect snapshots classified `trivial`; `24/24` planned 1–2 file Java fixtures classified `lite`; doc-only change classified `trivial`; partial-context small defect forced `full`. **Empirically confirms:** the `forced-specialists` arm is required to benchmark 3 specialists on the 24-snapshot suite. |
| **P11** | Does a worst-case 24-candidate + 8-verification frame fit inside 4 MiB and commit inside the 30 s finish reserve? | **PASS** | Worst-case max-length frame serialized to **445,149 bytes (434.7 KiB, 10.61% of 4 MiB)** and committed (`fsync` + dir `fsync`) in **0.34 ms**. |
| **P12** | Does root admission reject worktree `.git` files, symlinks, nested repos, product checkouts, and `0755` dirs before `mkdir`, and does control-byte-first redaction block spliced tokens? | **PASS** | All 6 unsafe paths rejected with zero directories created; control-byte-spliced `ghp_1234567890\x07...`, URL userinfo, and active keys completely scrubbed; `prepareContext` emitted zero label sentinels. |

### 9.1 Confirmed Control A time window

The operator confirmed the recommended policy before implementation on
2026-12-07. Full-flow Arm A keeps the exact `segment-3-budget-v1` stage
deadlines, with `discoveryEpochMs` unchanged. Arm A and Arm B therefore share
identical discovery windows and isolate verification's budget and latency
impact. No `arm-a-unsplit` arm is supported.

---

### 9.2 Frozen C8 protocol

The [C8 evaluation protocol](segment-4-c8-protocol.md) fixes the targeted
five-repeat prompt comparison, rotating five-repeat three-route development
comparison, and three-repeat independent acceptance before live C8 batches.
It keeps current schemas, monolithic discovery, and the existing budget policy.

## 10. Verification matrix for Segment 4 acceptance rows

Deterministic engineering checks and live model evidence are strictly separated. Live calls never substitute for deterministic contract checks. All six rows are complete as of C8.

| `PLAN.md` acceptance row | Deterministic proof (offline, zero live API calls) | Live evidence (explicit, separate) |
| --- | --- | --- |
| Local `review` & `eval` persist JSONL outside target repos (`0700`/`0600`, zero secrets) and support `history prune` safely after temp deletion | `bun run verify --area history`: root admission (worktree `.git` file, symlink, nested/product repo, `0755`), `0700`/`0600` assertions, secret-sentinel scan, multi-process >8 KiB writers, `SIGKILL` EOF tail + damaged-complete-row quarantine, `journals/review/` vs `journals/eval/` separation, newest-first early-stop `--limit` reads, `shard-sealed`, and `history prune` (dry-run default, `--apply` unlink preserving `keepMin`, unsealed active shards, and pinned `journals/eval/`), delete scratch dir then `bun run history`. | Completed in C1 and C3. A live local `review` survived scratch deletion with complete history records, and a deleted evaluation batch was reconstructed from durable journals. See the [checkpoint record](#11-implementation-checkpoint-order). |
| Development set & independent acceptance set trace to fixed commits, Java oracles, and human basis with zero label leakage | `bun run verify --area java` + `--area eval`: build all 8 families / 24 snapshots, assert deterministic SHAs match `commits.json`, verify `javac`/`java` oracle fails on every `defect` and passes on every `base`/`normal`/`fix`, verify zero family cross-split leakage, assert zero label sentinels in `material/`, `prompts.json`, and loopback HTTP requests. | Completed in C2 and C8. Maintainer adjudication covers all 8 families with operator-authorized attribution and no independent-human claim. The independent acceptance suite ran after development tuning settled and is stamped `acceptance-observed`. See [C8 results](segment-4-c8-results.md). |
| Control A (paired + full-flow) & Control B (`monolithic` vs `forced-specialists` vs `tiered-specialists`) under `segment-3-budget-v1` | `bun run verify --area eval`, `--area orchestration`, `--area runtime`: paired candidate-digest equality, build-enforced Arm A boundary, 3 concurrent scripted specialists under shared 512 KiB / 32 KiB / 256-req / `SIGUSR2` / role-timeout, `verify-request-policy` model check with interleaved sessions. | Completed. Live development batches ran at least three repeats per case under `segment-3-budget-v1`. Monolithic discovery remains the default because both Control B promotion comparisons were inconclusive. See [Control A results](segment-4-control-a-results.md) and [Control B results](segment-4-control-b-results.md). |
| One real single-factor prompt change & 3-way model comparison (primary, candidate, and tiered discovery/verification pair) | Deterministic regression (`bun run verify`) passes before every live batch; config parser enforces single-factor comparison rules and rejects invented prices. | Completed. The prompt treatment lost 5/5 known defects and was reverted. All 180 fixed-prompt development observations are retained; incomplete primary/candidate observations make challenger comparisons inconclusive, so primary remains selected. See [C8 results](segment-4-c8-results.md). |
| Failures, `unknown`, duplicates, pending adjudications, and zero denominators recompute accurately by hand | `src/eval-metrics.test.ts`: hand-calculated oracle tables proving `budgetTruncated` vs `executionFailed` in denominators, `N/A` on zero denominator / pending / conflicting DAG tips, root-cause dedup vs repeated feedback, missing price → `cost: unavailable`, and scratch-deleted digest parity. | Completed. C8 reports and comparisons were rebuilt from durable journals after batch scratch deletion. All six independent batch reductions passed and report digests matched. See [C8 results](segment-4-c8-results.md). |
| Replay fix, unfixed, location change, budget interruption, `/ai-review` active trigger, and opt-in `synchronize` churn guardrail | `bun run verify --area github` + `src/churn-guard.test.ts` + `src/feedback.test.ts` + `src/fixtures/java-lifecycle.test.ts`: H1 through H5 recheck/unknown separation, Mode 1 default caller checks (`opened`, `reopened`, `ready_for_review`, `issue_comment` `/ai-review`, `workflow_dispatch`), `issue_comment` non-PR/bot/permission `ignore`, `collectFeedback` exemption for `/ai-review`, `CommentState` v3 (`consecutiveUnconvergedAutoRuns`) pause at `1 + N` on opt-in `synchronize` with zero comment writes, convergence reset, and strict rejection of unsupported comment schema versions. | Completed in C7. Six hosted workflow runs showed Mode 1 automatic reports on open or ready, `/ai-review` active rechecks that retained finding and comment IDs, two zero-write churn pauses with unchanged comment digest and update time, manual `workflow_dispatch` bypass, and a convergence reset to 0. See the [C7 acceptance record](segment-4-c7-results.md). |

---

## 11. Implementation checkpoint order

Implementation status through C8 is recorded here. C1 is committed as
`8cd5ea4`, with local fault tests, a live review surviving scratch deletion,
and the Ubuntu 24.04 ext4 run
[47786687556](https://github.com/PulseInjector/ai-code-review/actions/runs/47786687556).
C2 is committed as `0e73363`, with all 32 external Java oracle outcomes and
24 fixed review snapshots verified. Its maintainer attribution names the
operator-authorized agent and makes no independent-human claim. C3 is
committed as `7d11070`, with hand-computed metrics, DAG conflicts and merges,
and durable reconstruction after scratch deletion. C4 is committed as
`6f98c40`, with 108 real development reviews, 144 complete observations,
64 adjudicated claims, and scratch-deleted report reconstruction. The
[Control A decision record](segment-4-control-a-results.md) retains the
protocol, stage losses, quality counts, usage, and limitations. C5 is committed as `bf4cfba`. Deterministic runtime, GitHub, evaluation,
and contract checks passed. Both configured models passed live smoke checks,
and a tiered dev-branch local review completed with one verified issue and exact
per-model token attribution. The initial candidate transport error and a separate
citation-invalid, batch-truncated review remain retained failure evidence.
C5 established fingerprint v2, handoff manifest v3, and frozen-batch schema v2.
C6 adds the canonical specialist registry, fixed-material scope tiers,
concurrent session ownership, parent-side merge validation, and Control B.
Its current batch schema is v3, config schema is v2, and metrics version is v3.
Deterministic checks cover three real concurrent SDK sessions, isolated signals,
shared read and request caps, and a bounded interleaved request-policy model.
The [Control B results](segment-4-control-b-results.md) retain the preregistered
five-repeat protocol, 180 live development reviews, and all 128 immutable
maintainer adjudications. Batch `a8d160b3-0819-41ef-806d-d7a97bbd10d8` used
clean product `5d1a116`. It produced 177 complete observations, two partial observations, and one
budget-truncated observation. Each arm retained 20/20 known defects. All claims
are adjudicated, including two explicit undecidable claims; pending is zero.
Unknown usage and incomplete execution make both promotion comparisons
inconclusive. Monolithic remains the default. Scratch-deleted report
reconstruction and independent metric reduction passed.

C7 is implemented in `12597ef`, with the hosted workflow pinned at `9397ac5`.
Its [acceptance record](segment-4-c7-results.md) records six successful hosted
runs, two zero-write pauses, active and manual recovery, stable finding and
comment identities, and convergence reset. CommentState is v3, review-result
is v3, and run-manifest is v4. Admission consumes the original review budget.

C8 fixes settled token accounting before freezing evaluations. Its single-factor
prompt treatment was rejected after five known-defect misses and restored in
`9878e7c`. The fixed-prompt route comparisons were inconclusive because primary
retained incomplete observations and unknown usage, so primary remains selected.
The independent acceptance batch completed 36/36 reviews, found all 12 known
defect instances, and produced no displayed alerts on 24 normal or fixed
observations. The [C8 results record](segment-4-c8-results.md) contains batch
identities, adjudications, usage, deterministic checks, and reconstruction
evidence. Acceptance is observed and cannot serve as unseen evidence for later
tuning.

Pre-implementation prototype gates (`P1`–`P3`, `P5`, `P8`–`P12`) remain valid and are recorded in Section 9 (with `P4`, `P6` legacy compat, and `P7` explicitly superseded by the updated design). Implementation proceeds sequentially on a new `feat/segment-4` integration branch (after `feat/segment-3` merges or branches cleanly per user direction), verifying each checkpoint before starting the next.

| Checkpoint | Scope & files | Executable deterministic evidence | Separate live evidence |
| --- | --- | --- | --- |
| **C1: Local JSONL store & `history` CLI** | `src/redact.ts`, `src/local-store.ts`, `src/cli.ts` (`history`, `history prune`, journal lifecycle around `review-local`), `package.json`, `src/verification/` (`--area history`). | `bun run typecheck`, `src/redact.test.ts`, `bun run verify --area history`, `bun run verify --area cli` (including Linux `ext4` + macOS APFS fault/permission/sentinel checks, `journals/review/` vs `journals/eval/` separation, newest-first early-stop, `shard-sealed`, and `history prune` dry-run/apply). | Run 1 local configured `review`, delete `<out>`, verify `bun run history` lists complete metadata with zero secrets and `history prune` reports accurate summary. |
| **C2: 8-family / 24-snapshot Java suite & truth catalog** | `fixtures/java-eval/{dev,acceptance}/*`, `src/fixtures/java-eval.ts`, `evals/cases.json`, `evals/labels/{dev,acceptance}/*.json`, `evals/assertions/*`, `evals/prices.json`, `evals/engineering.json`. | `bun run typecheck`, `bun run verify --area java`, `bun run verify --area snapshot` (deterministic SHAs, oracle defect-fail / normal-fix-pass, cross-split rejection, label-sentinel scan). | Human walkthrough & adjudicator attribution on all 8 families (no acceptance model execution yet). |
| **C3: Pure metrics, DAG adjudication & `eval` report/compare** | `src/eval-metrics.ts`, `src/eval.ts` (`adjudicate`, `report`, `compare`, frozen batch persistence), `src/cli.ts` (`eval`). | `bun run typecheck`, `src/eval-metrics.test.ts` (hand-computed golden vectors including `budget-truncated`, `N/A`, DAG conflicts, missing prices), `src/eval.test.ts` (delete scratch, recompute identical `inputsDigest`). | None required (pure deterministic math and store proof). |
| **C4: Shared review engine, build boundary & Control A** | `src/review-engine.ts`, `src/review.ts` (migrated options + verified-only facade), `src/contracts.ts` (`selectDisplayCandidates`), `scripts/check-boundaries.ts`, `src/eval.ts` (paired & full-flow Control A). | `bun run typecheck` (runs `scripts/check-boundaries.ts`), negative import-boundary tests, handoff rejection of Arm A JSON, `bun run verify --area cli --area eval --area github`. | Live **Control A** dev batch (>= 3 repeats/case) + human adjudication separating verification filtering, false kills, `unknown`s, and budget squeeze. |
| **C5: Tiered model routing & fingerprint v2 / handoff v3** | `src/model-routing.ts`, `src/scope.ts`, `src/state.ts`, `src/handoff.ts`, `src/pr-review.ts`, `src/publish.ts`, `src/comment.ts`, `src/product-identity.ts`, `src/runtime/{contracts,opencode-v227,worker-process}.ts`, `src/smoke/*`, `.github/workflows/review.yml`, `action.yml`, `src/action-entry.ts`. | `bun run typecheck`, `bun run smoke:sdk`, `bun run verify --area runtime --area github` (dual-model loopback routing via extensible `ModelRouteTarget` structures, strict rejection of cross-provider/cross-endpoint overrides and unsupported manifest versions, `publish` receiving zero model routing inputs while checking `manifest.routing` consistency with `fingerprintInput.routing`, scrubbing control-byte-spliced tokens across handoff and rendered PR comments, v2 fingerprint config-change reset, key-only stability). | `bun run smoke:model` against primary and candidate model IDs + 1 live tiered local review verifying per-model token attribution. |
| **C6: Concurrent specialist discovery & tiering (Control B)** | `src/orchestration.ts`, `prompts/specialists/{boundary,logic,contract}.md`, `src/discovery.ts`, `src/runtime/{opencode-v227,request-policy,review-output,context-limits}.ts`. | `bun run typecheck`, `src/orchestration.test.ts`, `src/runtime/scripted-provider.test.ts` (3 concurrent specialists, `SessionEventBus` on `session.execution.*`, isolated `SIGUSR2`, 512 KiB exact boundary, partial role failure), `verify-request-policy` model check updated for concurrent sessions, `bun run verify --area runtime --area orchestration`. | Live **Control B** dev batches (`monolithic` vs `forced-specialists` vs `tiered-specialists`, >= 3 repeats/case) under `segment-3-budget-v1`; keep monolithic unless preregistered gates pass. |
| **C7: Mode 1 PR triggers, `/ai-review` active trigger, & `CommentState` v3 churn guardrail** | `src/churn-guard.ts`, `src/state.ts` (`CommentState` `schemaVersion: 3`), `src/pr-contracts.ts` (`triggerSchema`), `src/feedback.ts` (`isReviewTriggerCommand`), `src/github.ts` (`issueCommentEventSchema` + permission check), `src/comment.ts`, `src/action-entry.ts`, `.github/workflows/review.yml`, `action.yml`, `scripts/workflows.ts`, `examples/caller.yml`. | `bun run typecheck`, `src/churn-guard.test.ts`, `src/feedback.test.ts`, `src/state.test.ts`, `scripts/workflows.test.ts`, `bun run verify --area github` (H1–H5 replay, Mode 1 caller triggers, `/ai-review` auth + `ignore` paths, `collectFeedback` exemption, `consecutiveUnconvergedAutoRuns` pause at `1 + N` with zero comment writes, convergence reset, active `/ai-review` & `workflow_dispatch` bypass, unsupported schema rejection). | Hosted PR replay confirming Mode 1 open/ready auto-review, `/ai-review` active recheck, and opt-in `synchronize` pause notice in Actions summary with zero comment mutations. |
| **C8: Single-factor prompt tuning, 3-way model comparison & acceptance gate** | Pre-C8 token-accounting fix in `src/runtime/opencode-v227.ts` & `src/runtime/runtime.test.ts` (count `stats.tokens.input + stats.tokens.cache.read + stats.tokens.cache.write` and `stats.tokens.output + stats.tokens.reasoning` before freezing C8 batches so cached/reasoning models are not undercounted in `token ratio <= 1`), one evidence-driven prompt commit (`prompts/*.md`), `evals/configs/*.json`, updated `PLAN.md` & `docs/segment-4-design.md` decision record. | **PASS:** `bun run verify`, `bun run verify --area runtime --area orchestration --area eval --area github`, and `bun run verify doctor`; cached input and reasoning output accounting regression passes. | **COMPLETE:** Prompt treatment rejected and reverted; fixed-prompt 180-review comparison retains incomplete slots and selects primary under the frozen fallback; independent acceptance completed 36/36 with all 12/12 known defect instances found and no displayed normal/fix alerts. Reports and comparisons rebuild from durable journals with matching digests. See [C8 results](segment-4-c8-results.md). |

---

## 12. Handoff to Segment 5 (Frozen Baseline and Known Limits)

This section records the technical state Segment 4 hands to Segment 5 design. Product scope and the Segment 5 plan remain in [PLAN.md](../PLAN.md#segment-5-release-and-frictionless-independent-onboarding). The Segment 5 design document does not exist yet.

### 12.1 Frozen defaults and current schemas

- Discovery is monolithic by default. Concurrent specialist discovery and change tiering did not beat the baseline under the preregistered Control B rules. See [Control B results](segment-4-control-b-results.md).
- Routing uses the primary model for both phases by default. `REVIEW_VERIFICATION_MODEL_ID` optionally routes verification and rechecks to a second model on the same provider, endpoint, and key. The tested primary model was `deepseek-v4.1-flash`. Both C8 challenger comparisons were inconclusive, so primary remains selected. See [C8 results](segment-4-c8-results.md).
- `prompts/verify.md` is the restored baseline from `9878e7c`. The C8 prompt treatment is rejected and reverted.
- Current persisted versions are `CommentState` v3 (`src/state.ts:121`), review-result v3 (`src/handoff.ts:69`), run-manifest v4 (`src/handoff.ts:86`), `fingerprintVersion: 2` (`src/scope.ts:13`), eval batch v3 (`src/eval-metrics.ts:17`), eval config v2 (`src/eval-metrics.ts:10`), and metrics v3 (`src/eval-metrics.ts:185`).
- The 12-snapshot independent acceptance suite is marked `acceptance-observed`. Any later tuning confirmation needs a new retained scenario, because this suite can no longer serve as unseen evidence.

### 12.2 Release-pin carryover into Segment 5 Step 1

- `.github/workflows/review.yml` lines 46 and 95 pin the Action to `12597efe2ac328ed4469e8acecff8e0fea716d7f`. `examples/caller.yml` line 24 pins the reusable workflow to `9397ac5b96da6414a01055948782dd6a7da4a227`. These are the C7 hosted-acceptance baseline: Action `12597ef` and workflow `9397ac5`.
- Both pins predate the C8 cached-input and reasoning-output token accounting fix in `c447411`. `src/runtime/opencode-v227.ts:263-264` now settles input usage as uncached input plus `cache.read` and `cache.write`, and output usage as visible output plus `reasoning`.
- Segment 5 Step 1 must ship and verify Action version A, then reusable workflow version B that references A, advance both pins past C8 and all Segment 5 changes, and confirm the result with a hosted run.

### 12.3 Known Segment 5 onboarding edges from Segment 4 review

These edges are non-blocking for the Segment 4 merge. Segment 5 onboarding work should address them.

- `src/action-entry.ts:89-99` pre-writes `admission=pause` to `GITHUB_OUTPUT` for every `pull_request` event before it validates `automatic-follow-up-limit` (`:98`) or runs `readReviewAdmission` (`:99`). A Mode 1 (`opened`, `reopened`, `ready_for_review`) preflight configuration error therefore fails the `review` job red, while the skipped `publish` job leaves no failure note on the PR.
- `examples/caller.yml:23` matches `/ai-review` and `/ai-review run` with exact string equality (`==`). A comment with trailing whitespace or a newline is silently skipped, even though `src/feedback.ts:21` trims the body before matching.
- `src/finding-report.ts:18` renders copyable `/ai-review <ID> reopen <reason>` commands only for closed findings. Ready-to-copy disposition commands beside open findings remain for Segment 5 Step 1.

### 12.4 Deferred runtime and pricing limits observed in C8

These limits stay deferred past Segment 4. Segment 5 design should account for them without mixing scope.

- `src/runtime/context-limits.ts:97-113` treats every native `read` truncation as `pending` (`:100`). A model that reads a small `limit` slice without paging to the end of the file leaves the page pending, which downgrades the review to `partial`. A partial review cannot produce a promotable checkpoint (`src/state.ts:545-550`), and `nextUnconvergedAutoRuns` (`src/churn-guard.ts:32`) resets only on a complete review with zero open findings.
- `src/runtime/request-policy.ts:117` and `:232` use one 60-second `slot.deadline` across every retry attempt of a logical request. The deadline comes from `requestMs: 60_000` in `requestLimits` (`src/budget-policy.ts:11`), and each retry needs `sendAdmissionMs: 15_000` of remaining time from the same object. A stalled HTTP 200 stream past about 44 seconds therefore exhausts retry admission and fails as `discovery-timeout` with unknown usage, even when discovery stage time remains.
- `src/eval-metrics.ts:174-180` applies one `inputPerMillion` rate to settled `inputTokens`, and the settlement merges `cache.read` and `cache.write` into that total. `evals/prices.json` stays empty (`schemaVersion: 1`, no entries), so cost remains `unavailable` until cache-aware rates or actual provider or gateway billing records exist.
