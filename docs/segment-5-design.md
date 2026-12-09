# Segment 5 design: core hardening, onboarding polish, and release

**Status:** C1–C4 implementation and acceptance are complete on
`feat/segment-5`, pending integration review. C1–C3 deterministic verification
passed. C4 deterministic, local live, and hosted lifecycle acceptance passed.
See [the Segment 5 release verification record](segment-5-release-results.md).
**Target release:** `v1.0.0` (two-step A-then-B SHA-pinned Action and reusable
workflow).

Implemented checkpoints: C1 `2bcf822`, C2 `1b5b8bc`, and C3 `563fbe8`.
The full offline suite passes 710 tests and the SDK, Java, CLI, snapshot, and
history journeys. Both serial request-policy models, the concurrent model,
six TLC mutations, and four real-hook mutations pass. Local live model smoke,
the defect, guarded, and incomplete-material reviews, and the complete hosted
PR lifecycle pass.

This segment completes the first open-source release of `ai-code-review`: closing
the runtime reliability and PR onboarding defects left open in Segment 4,
reducing setup friction across both GitHub Actions and the local CLI, presenting
the system's verified core capabilities clearly in repository documentation, and
proving the final release across offline checks, local live-model smoke runs,
and a hosted GitHub Actions PR lifecycle.

---

## 1. Inherited baseline and proposed change

### 1.1 Inherited baseline (`846815e`)

Segment 4 merged into `main` in PR #21 (`846815e`) with the following frozen
baseline:

- **Architecture and runtime:** TypeScript program executed by Bun `1.4.4`,
  driving isolated `@opencode/sdk@2.2.7` / `@opencode/plugin@2.2.7` workers with
  zero standalone backend or database server.
- **Frozen review defaults:** Monolithic discovery (`src/orchestration.ts`),
  primary model routing across discovery/verification/rechecks
  (`src/model-routing.ts`), restored baseline `prompts/verify.md` (`9878e7c`),
  and C8 settled token accounting (`src/runtime/opencode-v227.ts:263-264`, commit
  `c447411`, counting uncached input + `cache.read` + `cache.write` and visible
  output + `reasoning`).
- **Current persisted and trace schemas:** `CommentState` v3 (`src/state.ts:121`),
  `review-result` v3 (`src/handoff.ts:69`), `run-manifest` v4
  (`src/handoff.ts:86`), `fingerprintVersion: 2` (`src/scope.ts:13`),
  `local-store` frame v1 (`src/local-store.ts:48`), `eval` config v2
  (`src/eval-metrics.ts:10`), `eval` batch v3 (`src/eval-metrics.ts:17`),
  `metrics-v3` (`src/eval-metrics.ts:185`), and `prices` v1
  (`src/model-routing.ts:47`).
- **Release pins carried in:** `.github/workflows/review.yml` pins
  `PulseInjector/ai-code-review@12597efe2ac328ed4469e8acecff8e0fea716d7f`, and
  `examples/caller.yml` pins
  `PulseInjector/ai-code-review/.github/workflows/review.yml@9397ac5b96da6414a01055948782dd6a7da4a227`
  (the C7 hosted-acceptance baseline, which predates C8 `c447411`).
- **Evaluation status:** The 12-snapshot independent acceptance suite completed
  36/36 reviews with 12/12 known defect instances detected and 0/24 displayed
  false alerts on normal/fixed snapshots, and is permanently marked
  `acceptance-observed`.
- **Known defects and onboarding friction inherited from Segment 4:**
  1. `src/runtime/context-limits.ts:97-113` sets `record.pending = true`
     whenever `event.result.metadata?.truncated === true`. In OpenCode v2.2.7
     (`node_modules/@opencode/core/dist/chunks/skill-x2mejp05.js:226-235`),
     `makeTextPage` sets `TextPage.truncated = (result.next !== undefined)` as a
     pagination cursor signal whenever a file continues past the requested
     `limit` slice. A normal bounded slice read therefore leaves `pending: true`,
     downgrading clean runs to `partial`, blocking incremental checkpoint
     promotion (`src/state.ts:545-550`), and preventing
     `consecutiveUnconvergedAutoRuns` reset (`src/churn-guard.ts:32`).
  2. `src/runtime/request-policy.ts:117,132,232` binds one sticky 60-second
     `slot.deadline` across every retry attempt of a logical call. A stalled
     HTTP 200 stream past ~44 seconds leaves under `sendAdmissionMs` (`15_000`
     ms), exhausting retry admission and aborting as stage timeout with
     unknown usage even when discovery/verification phase budget remains.
  3. `src/action-entry.ts:89-95` pre-writes `admission=pause` for
     `pull_request` events and `admission=ignore` for `issue_comment` events
     before validating inputs (`automatic-follow-up-limit`, `readProductIdentity`)
     or running `readReviewAdmission`. A Mode 1 preflight error fails `review`
     while `.github/workflows/review.yml:78` skips `publish`, leaving no failure
     notice on the PR.
  4. `examples/caller.yml:23` compares `github.event.comment.body` with `==`
     against `/ai-review` and `/ai-review run`, silently ignoring trailing
     whitespace or newlines even though `src/feedback.ts:21` trims the body.
  5. `src/finding-report.ts:18` renders copyable commands only beside closed
     findings (`reopen`), omitting quick-copy disposition commands beside open
     findings.
  6. `REVIEW_MODEL_PROVIDER_ID` / `model-provider-id` is mandatory even though
     OpenCode's embedded OpenAI-compatible adapter only needs a non-colliding
     local provider identifier (`src/runtime/opencode-v227.ts:376`), and
     `src/cli.ts:27-43` requires all four flags (`--repo`, `--base`, `--head`,
     `--out`) on every local review while printing no human summary or
     actionable missing-env guidance.
  7. [README.md](../README.md) is a 33-line stub that omits the system's core
     capabilities, architecture, and verified evaluation evidence; `docs/` lacks
     an index and compact troubleshooting/trust-boundary tables.

### 1.2 Proposed Segment 5 change

Segment 5 delivers four ordered checkpoints (`C1`–`C4`):

1. **C1 — Core runtime reliability hardening:** Separate self-describing `read`
   pagination from runtime read-budget clipping and line truncation in
   `src/runtime/context-limits.ts`; decouple per-attempt 60-second request
   deadlines from the immutable session/phase deadline in
   `src/runtime/request-policy.ts`, record a structured SDK-derived
   `failureClass` on `RequestRecord`, and update the TLA+ formal model,
   sensitivity mutations, and `verify-request-policy` skill.
2. **C2 — PR onboarding, workflow, and interaction fixes:** Fix preflight
   failure visibility in `src/action-entry.ts`; make
   `REVIEW_MODEL_PROVIDER_ID` / `model-provider-id` optional (default
   `openai-compatible`); widen `examples/caller.yml`'s `issue_comment` coarse
   gate to `startsWith(github.event.comment.body, '/ai-review')` backed by
   `src/feedback.ts`; render single-line copyable disposition blocks beside open
   findings in `src/finding-report.ts`; add mechanical 40-char SHA pin checking
   across `action.yml`, `.github/workflows/*.yml`, and `examples/caller.yml`.
3. **C3 — Lightweight local CLI ergonomics:** Default `--repo` (`cwd`),
   `--head` (`HEAD`), and `--out` (a fresh private `<storeRoot>/runs/...`
   directory outside Git checkouts) while keeping `--base` explicit and full
   4-flag invocations backward compatible; add actionable secret-free
   configuration error guidance and a compact `stderr` summary alongside the
   single-line JSON `stdout` output.
4. **C4 — Core-capability documentation and A-then-B release verification:**
   Rewrite [README.md](../README.md) leading with verified core capabilities and
   architecture, add `docs/README.md` index, append debugging-map and
   trust-boundary tables to
   [architecture-explanation.md](architecture-explanation.md), align
   [ENVIRONMENT.md](../ENVIRONMENT.md) and [.env.example](../.env.example),
   ship the two-step A-then-B SHA-pinned release (`v1.0.0`), and verify it
   across offline checks, local live smoke, and one hosted GitHub Actions PR
   lifecycle.

**Schema compatibility:** Segment 5 introduces zero breaking changes to any
persisted wire format. `CommentState` v3, `review-result` v3, `run-manifest` v4,
`fingerprintVersion: 2`, `local-store` v1, and all evaluation schemas keep their
current version numbers and continue to fail closed on unsupported versions.
Additive runtime trace fields (`truncationKind` on `ReadRecord` and
`failureClass` on `RequestRecord`) are optional on runtime trace schemas in
`src/runtime/contracts.ts` and do not touch `src/history-wire.ts`.

**Explicit non-goals:** No external-user recruitment or roleplay trial window; no
online saved-hours claims; no reopening of Segment 4's `acceptance-observed`
suite or C-layer eval gate/pricing rework; no `--preview` CLI flag, mid-stream
SSE idle timer, standalone binary/Docker packaging, backend server, fork PR
support, or `src/` directory restructuring.

---

## 2. Caller-visible usage

### 2.1 Local CLI (`bun run review`)

```sh
bun run review -- [--repo <path>] --base <revision> [--head <revision>] [--out <new-directory>]
```

- **Flag defaults and backward compatibility:**
  - `--repo` defaults to `process.cwd()`.
  - `--base` remains required so the reviewer never guesses the comparison base.
  - `--head` defaults to `"HEAD"`.
  - `--out` defaults to a newly generated, non-existent private directory
    `<storeRoot>/runs/<YYYYMMDDTHHMMSSZ>-<shortRunId>`, where `<storeRoot>` is
    resolved through `resolveStoreLocation` (`REVIEW_HISTORY_DIRECTORY`,
    `$XDG_DATA_HOME/ai-code-review`, or `~/.local/share/ai-code-review`) and the
    parent `runs/` directory is created privately (`0700`, symlink-free, outside
    any Git checkout). Supplying an explicit `--out` retains existing semantics
    (must be non-existent, outside Git checkouts, with an existing parent).
  - Passing all four flags explicitly remains 100% compatible.
  - `LOCAL_HELP` retains the substring contract checked by
    `src/verification/review-cli.ts:20` (`/usage:.*--repo.*--base.*--head.*--out/u`),
    updated to show optional brackets:
    `usage: bun run src/cli.ts [--repo <path>] --base <revision> [--head <revision>] [--out <new-directory>]`.
- **Model configuration (`REVIEW_MODEL_*`):**
  - `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY` are
    required only when model work runs (zero-change and all-omitted runs skip
    model configuration and remain credential-free).
  - `REVIEW_MODEL_PROVIDER_ID` is optional; omitted, empty, or whitespace-only
    resolves to `"openai-compatible"`.
  - When `loadModelConfiguration` fails in local CLI execution, `cli.ts` emits
    an actionable, secret-free diagnostic naming only the missing or invalid
    variable names (never echoing values), pointing to `.env.example` and
    `bun run verify doctor --live`.
- **Streams and exit codes:**
  - `stdout` writes exactly one JSON line (`{ runDirectory, result, history }`)
    on command completion so machine callers keep an identical contract.
  - `stderr` prints a compact, redacted 3–4 line human summary on local review
    completion (`status`, verified issue count, `report.md` path, and omission
    or failure reason when `status !== "complete"`), plus any diagnostic on
    error. (`src/cli.test.ts:96,123,190` will be updated in C3 to assert the
    updated help line and compact secret-free `stderr` summary.)
  - Exit `0`: `result.status` is `complete`, `partial`, or `skipped` and
    `history.kind === "committed"`. Exit `1`: invalid CLI options, invalid
    configuration, `result.status === "failed"`, or `history.kind === "failed"`.

### 2.2 GitHub Action, reusable workflow, and canonical PR comment

- **Reusable workflow inputs (`.github/workflows/review.yml`, `scripts/workflows.ts`):**
  - `model-provider-id` changes from `required: true` to
    `required: false`, `default: openai-compatible`.
  - All other inputs, job permissions, artifact names, and two-job secret
    isolation stay unchanged.
- **Caller example (`examples/caller.yml`, `scripts/workflows.ts`):**
  - Omits `model-provider-id` from the default `with:` block (three required
    repository values: `vars.REVIEW_MODEL_BASE_URL`, `vars.REVIEW_MODEL_ID`,
    and `secrets.REVIEW_MODEL_API_KEY`; explicit `model-provider-id` overrides
    remain supported if passed).
  - Updates the `issue_comment` coarse trigger filter from strict equality
    (`== '/ai-review' || == '/ai-review run'`) to:
    `startsWith(github.event.comment.body, '/ai-review')`.
    `src/feedback.ts:20-22` (`isReviewTriggerCommand`) and
    `src/github.ts:893-916` (`readReviewAdmission`) remain the sole grammar and
    permission authority.
  - `renderCallerWorkflow(workflowCommit, tag?)` supports appending `# <tag>`
    after the 40-char commit SHA on the `uses:` line (for example, `# v1.0.0`),
    keeping immutable SHA pinning while showing the human-readable release tag.
- **Preflight failure visibility (`src/action-entry.ts`):**
  - Initializes `admission: ""` instead of pre-writing `pause` or `ignore`
    before `readReviewAdmission` runs.
  - Writes `admission=pause` or `admission=ignore` to `GITHUB_OUTPUT` only after
    `readReviewAdmission` returns that decision.
  - On preflight or initialization failure, `runAction` emits a sanitized
    `::error::[<code>] <message>` annotation to `stdout` (after `::add-mask::`),
    writes `[<code>] <message>` to `stderr`, appends a sanitized Markdown
    failure notice to `GITHUB_STEP_SUMMARY` when `GITHUB_STEP_SUMMARY` is
    present and valid, and exits `1`.
  - Because `admission` stays `""` on preflight errors after `GITHUB_OUTPUT`
    initialization, `.github/workflows/review.yml`'s `publish` job executes its
    existing `artifact-missing` path (`src/publish.ts:117-119`), updating the
    canonical PR comment with the failure status, Actions run link, and any
    retained `### Last usable report`.
- **Open-finding copyable disposition commands (`src/finding-report.ts`):**
  - For each finding with `tracking.state === "open"`, `findingSummary` appends
    an indented single-line fenced code block triggering GitHub's native copy
    button:
    ````markdown
      ```text
      /ai-review <FINDING_ID> false-positive <reason>
      ```
    ````
  - When at least one open finding exists in `findings`, `findingSummary`
    appends one shared footer legend listing the available actions
    (`false-positive`, `expected`, `accept-risk`, `defer`,
    `duplicate-of <TARGET_ID>`) and single-line grammar note (`1–240` code
    points on one line; `reopen` remains beside closed findings). Zero-finding
    and closed-only reports remain unchanged so existing zero-finding golden
    comment tests stay exact.

### 2.3 Documentation and showcase surface (C4)

- **[README.md](../README.md) (~180–220 lines):** Leads directly with what the
  product has built and proved, using standard industry terminology:
  1. **Core capabilities:** CI-native orchestration over OpenCode; shared
     read-only snapshot and per-file diff directory; independent verification
     with fresh context and fixed-snapshot file/line citation checks (signal
     over noise); incremental re-review with versioned canonical PR-comment
     state (`CommentState` v3), finding lifecycle follow-up, and review
     convergence guardrails; production-shared fixed evaluation suite and local
     append-only JSONL history.
  2. **Proof & live showcase:** 36/36 independent acceptance runs completed
     (12/12 known defects found, 0/24 normal/fixed false alerts), plus a link to
     the live hosted GitHub Actions PR verified in C4.
  3. **Quick start:** Three-step GitHub Actions onboarding and minimal local CLI
     invocation.
  4. **Architecture & storage boundary:** Single Mermaid diagram plus explicit
     dual-tier storage summary (PR state in one canonical comment, short-lived
     Actions artifacts, user-local JSONL outside target repositories).
  5. **Design discipline & scope/limits:** Brief note that monolithic discovery
     and primary routing reflect fixed-eval outcomes rather than guesswork,
     followed by a concise 4-bullet *Scope & Limitations* list (advisory review
     not merge gate; same-repo collaborator branches only; `acceptance-observed`
     evaluation set and tokens-only pricing without cache-aware USD billing;
     per-attempt 60s request deadline without a mid-stream SSE idle timer).
- **Documentation index & engineering reference:** Add `docs/README.md` as a
  compact table of contents and append two compact reference tables to
  [docs/architecture-explanation.md](architecture-explanation.md): a
  symptom-to-owning-module debugging map and a concise trust-boundary summary.
  Align [ENVIRONMENT.md](../ENVIRONMENT.md) and [.env.example](../.env.example)
  with optional `REVIEW_MODEL_PROVIDER_ID` and C1/C3 behavior.

---

## 3. Module ownership and trust boundaries

`scripts/check-boundaries.ts` enforces compile-time import isolation across
`src/`: `src/local-store.ts` may only be imported by `src/cli.ts` and
`src/eval.ts`, and `src/review-engine.ts` cannot perform GitHub, publishing, or
history I/O. Segment 5 preserves all boundary rules without modification.

| File | Owned responsibility in Segment 5 | Trust boundary (trusted vs. untrusted) |
| --- | --- | --- |
| `src/runtime/context-limits.ts` | Separates SDK `read` pagination metadata from hard clipping and line truncation (`C1`). | Treats tool output content/metadata as untrusted runtime output; enforces material-directory path confinement and byte caps before returning text to model. |
| `src/runtime/contracts.ts` | Adds optional `truncationKind` on `readRecordSchema` and `failureClass` on `requestRecordSchema` (`C1`). | Validates untrusted worker IPC/progress records strictly with Zod before parent consumption. |
| `src/runtime/request-policy.ts` | Decouples per-attempt `attemptDeadline` from immutable session `state.deadlineEpochMs`; adds `classifyRequestError` (`C1`). | Treats SDK error objects and HTTP statuses as untrusted provider input; enforces attempt caps, redirects disabled, and phase bounds independently of provider responses. |
| `scripts/check-request-policy-model.ts` & `.claude/skills/verify-request-policy/*` | Formal TLA+ verification and disposable-copy sensitivity mutations matching updated three-level clocks (`C1`). | Runs TLC on fixed specs and checks 1:1 correspondence with `src/budget-policy.ts` and `src/runtime/request-policy.ts`. |
| `src/model-routing.ts` | Defaults omitted/blank `REVIEW_MODEL_PROVIDER_ID` to `"openai-compatible"` (`C2`). | Validates endpoints (credential-free HTTP/HTTPS), model IDs, and provider IDs; rejects cross-phase overrides. |
| `src/action-entry.ts` | Removes premature `admission=pause|ignore`; emits sanitized `::error::` and `GITHUB_STEP_SUMMARY` (`C2`). | Treats env/event inputs as untrusted; masks secrets first (`::add-mask::`), redacts credentials and `::` markers before stdout/stderr/summary output, never passes `model-api-key` to `publish`. |
| `scripts/workflows.ts` & `scripts/workflows.test.ts` | Optional `model-provider-id`, `startsWith` comment coarse gate, optional `# vX.Y.Z` annotation, mechanical 40-char SHA pin validator (`C2`). | Prevents unpinned branch/tag references (`@main`, `@v1`) across `action.yml`, `.github/workflows/*.yml`, and `examples/caller.yml`; keeps two-job secret/write separation. |
| `src/finding-report.ts` | Renders single-line copyable `/ai-review` block beside open findings + conditional legend (`C2`). | Treats finding IDs as schema-validated tokens; escapes all model-derived prose via caller callback (`sanitizeCommentText` / `escapeMarkdown`). |
| `src/cli.ts` | Defaults `--repo`, `--head`, and private outside-repo `--out`; adds actionable config errors and compact `stderr` summary (`C3`). | Resolves auto `--out` via `resolveStoreLocation` (`0700`, symlink-free, non-Git); redacts tokens from `stderr` summary and errors; keeps `stdout` pure JSON. |
| `README.md`, `ENVIRONMENT.md`, `.env.example`, `docs/*` | Core-capability presentation, setup alignment, index, debugging & trust tables, C4 live record (`C4`). | Contains zero credentials, private notes, or stale pins. |

---

## 4. Data contracts, identities, and unconstructable states

### 4.1 Read pagination vs. hard truncation (`src/runtime/context-limits.ts`, `src/runtime/contracts.ts`)

OpenCode v2.2.7 (`node_modules/@opencode/core/dist/chunks/skill-x2mejp05.js:226-235`)
emits `TextPage` with `truncated: result.next !== undefined` simply to indicate
that further lines exist past the requested `offset`/`limit` window, whereas
single-line length truncation appends `... (line truncated to <N> chars)`.

Add `truncationKindSchema`:

```ts
export const truncationKindSchema = z.enum(["pagination", "line-limit", "search-limit", "read-budget"])
```

Add `truncationKind: truncationKindSchema.optional()` to `readRecordSchema`
(`src/runtime/contracts.ts:108-113`). Truth table in `execute.after` (and
`execute.before` when `budget.exhausted`):

| Tool | Hook status | `clipped` (`output !== source`) | `lineTruncated` (`... (line truncated to `) | `nativeTruncated` (`metadata.truncated === true`) | `record.truncationKind` | `record.truncated` | `record.pending` | `budget.truncated` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Any | `budget-exhausted` | — | — | — | `"read-budget"` | `true` | `true` | `true` |
| Any | `error` | — | — | — | `undefined` | `false` | `false` | unchanged |
| `read` | `completed` | `true` | any | any | `"read-budget"` | `true` | `true` | `true` |
| `read` | `completed` | `false` | `true` | any | `"line-limit"` | `true` | `true` | `true` |
| `read` | `completed` | `false` | `false` | `true` | `"pagination"` | `false` | `false` | unchanged |
| `read` | `completed` | `false` | `false` | `false` | `undefined` | `false` | `false` | unchanged |
| `grep` / `glob` | `completed` | `true` | — | any | `"read-budget"` | `true` | `true` | `true` |
| `grep` / `glob` | `completed` | `false` | — | `true` | `"search-limit"` | `true` | `true` | `true` |
| `grep` / `glob` | `completed` | `false` | — | `false` | `undefined` | `false` | `false` | unchanged |

- **Model-facing metadata:** `event.result.metadata.truncated` returned to the
  SDK session is set to `record.truncated || record.truncationKind === "pagination"`
  so the model still observes native pagination cues when paging a file, while
  our runtime completeness tracking (`record.truncated`, `record.pending`,
  `budget.truncated`) stays strictly `false` for clean bounded `read` slices.
- **Follow-up resolution:** Only `record.pending === true` entries participate in
  previous-page clearing (`read` covering `previous.nextOffset`, or non-truncated
  `grep`/`glob`).
- **Unconstructable state:** An unclipped, non-line-truncated `read` slice can
  never produce `record.pending === true`, emit `"Uncovered tool request"` in
  `coverage.notes`, or force a `complete` review to `partial`.

### 4.2 Three-level request clocks and `failureClass` (`src/runtime/request-policy.ts`, `src/runtime/contracts.ts`)

Remove sticky `deadline?: number` from `CallSlot`:

```ts
type CallSlot = {
  lastAttempt: number
  retrying: boolean
  logicalCall?: number
  record?: RequestRecord
}
```

The three clock levels interact strictly monotonically:

1. **Level 1 — Immutable phase/session deadline (`state.deadlineEpochMs`):**
   Copied at `register({ sessionId, phase })`. Never mutates or borrows across
   sessions.
2. **Level 2 — Per-attempt wire deadline (`attemptDeadline`):** Computed
   freshly inside `requestHook` on every attempt as:
   `const attemptDeadline = Math.min(now() + limits.requestMs, state.deadlineEpochMs)`.
   Send admission requires `now() + limits.sendAdmissionMs <= attemptDeadline`.
   `DEADLINE_HEADER` and `record.deadlineEpochMs` carry `Math.floor(attemptDeadline)`.
3. **Level 3 — Retry admission (`retryHook`):** Checks `isRetriableRequestError`,
   `MAX_ATTEMPTS = 3`, `RETRY_DELAYS_MS = [1_000, 2_000]`, and:
   `now() + delay + limits.sendAdmissionMs > state.deadlineEpochMs`.
   A slow/stalled attempt 1 no longer starves attempt 2 when phase time remains;
   if the phase budget itself cannot hold `delay + sendAdmissionMs`, `retryHook`
   stops with `stageTimeoutCode(state.phase)` and `stops.set(sessionID, ...)`.

**Structured error classification (`failureClass`):** Add
`requestFailureClassSchema` and optional `failureClass` on `requestRecordSchema`
(`src/runtime/contracts.ts:54-66`):

```ts
export const requestFailureClassSchema = z.enum([
  "rate-limit", "timeout", "transport", "server-error",
  "auth", "quota", "invalid-request", "content-filter", "other",
])
```

`classifyRequestError(error: SessionRequestError)` maps strictly from SDK
`error.type` and numeric `error.status` (never inspecting error message text)
with explicit precedence matching `isRetriableRequestError`:
1. `provider.auth` or status `401`/`403` → `"auth"`
2. `provider.quota`, `provider.free-limit`, `provider.go-limit`,
   `provider.budget-limit`, `provider.model-budget-limit`,
   `provider.chatgpt-limit` → `"quota"`
3. `provider.content-filter` → `"content-filter"`
4. `provider.invalid-request`, `provider.invalid-output`,
   `provider.unsupported-operation`, `provider.no-route` or `400`/`404`/`422` →
   `"invalid-request"`
5. `provider.rate-limit` or status `429` (after quota check) → `"rate-limit"`
6. `provider.timeout` or status `408`/`504` → `"timeout"`
7. `provider.transport` → `"transport"`
8. Status `500`/`502`/`503`/`529` → `"server-error"`
9. Fallback → `"other"`

`retryHook` records `record.failureClass = classifyRequestError(event.error)`
when closing a `started` or HTTP-200 streaming transport/timeout record (keeping
`record.outcome = "transport-error"` for retriable failures and closing
non-retriable open records with `failureClass` too when applicable).

**TLA+ formal model updates (`RequestPolicy.tla`, `ConcurrentSessions.tla`, `scripts/check-request-policy-model.ts`):**
- `RequestPolicy.tla`: remove sticky logical `requestDeadline` initialization in
  `ModelRequest`; compute per-attempt `AttemptDeadline == s.attemptDeadline` in
  `SendRequest` (`s.attemptDeadline = Min(s.sessionDeadline, s.now + RequestSeconds)`),
  check `s.now + AdmissionSeconds <= Min(s.sessionDeadline, s.now + RequestSeconds)`
  at `SendRequest` and `s.now + RetryDelay + AdmissionSeconds <= s.sessionDeadline`
  at `ApproveRetry`/`RejectRetryDeadline`, and expire `inFlight` at
  `Min(s.sessionDeadline, s.attemptDeadline)`.
- `PolicyInvariant` requires: `wireAttempts <= 3`, `wireAttempts <= approvals + 1`,
  `AdmissionWindow` (`admissionSafe`), `RetryApprovalHasEvidence` (`approvalSafe`
  against `InitialRemaining`), `RetryDelayHonored`, and updated
  `DeadlineIdentity` (`s.sessionDeadline \in {0, InitialRemaining}` and
  `s.attemptDeadline <= s.sessionDeadline`).
- `ConcurrentSessions.tla`: mirrors per-attempt `attemptDeadline` bounded by
  immutable `registry[i]` (`Stage(i)`), with `Approve(i)` bounded by
  `registry[i]`.
- `scripts/check-request-policy-model.ts`: replaces the old
  `renewed-deadline` and `product-renewed-deadline` mutations (which tested
  the removed sticky logical-call deadline) with `unbounded-attempt-deadline`
  (TLC mutation removing `Min(s.sessionDeadline, ...)` on `attemptDeadline`)
  and `product-unbounded-attempt-deadline` (TS mutation changing
  `Math.min(now() + limits.requestMs, state.deadlineEpochMs)` to
  `now() + limits.requestMs` while asserting the phase-bounded attempt test fails).

**Unconstructable states:**
- >3 wire attempts per logical call (`attempt <= 3`).
- Unapproved retry (`attempt > 1 && !slot.retrying`).
- Attempt deadline exceeding `Math.min(now + limits.requestMs, state.deadlineEpochMs)`.
- Late request borrowing another session's phase deadline.
- Retry approved with `< delay + sendAdmissionMs` left before `state.deadlineEpochMs`.

### 4.3 Default `providerId` and `ModelRouting` (`src/model-routing.ts`)

- Define `export const DEFAULT_MODEL_PROVIDER_ID = "openai-compatible"` (verified
  absent from OpenCode v2.2.7's built-in provider snapshot in
  `node_modules/@opencode/core/dist/chunks/skill-s9f4vhvt.js`).
- `resolveModelRouting({ env })` resolves `providerId` as
  `env.REVIEW_MODEL_PROVIDER_ID?.trim() || DEFAULT_MODEL_PROVIDER_ID`.
- Explicit `"openai-compatible"` and omitted/blank `REVIEW_MODEL_PROVIDER_ID`
  produce byte-identical `ModelRouting` and `fingerprintVersion: 2` digests;
  invalid non-empty identifiers (e.g., containing spaces or leading punctuation)
  continue to fail `providerIdSchema`.

---

## 5. Failure, partial, skipped, and terminal states

| Condition | Terminal status & code | Checkpoint & PR comment effect | What survives on disk / GitHub |
| --- | --- | --- | --- |
| Bounded `read` slice (`limit` < file lines) without budget clip or line truncation | `complete` (if no other omission) | Checkpoint promotes cleanly; `consecutiveUnconvergedAutoRuns` eligible to reset when 0 open findings | `tool-trace.json` records `truncationKind: "pagination", pending: false`. |
| Runtime `read-budget` clip, line > max chars (`line-limit`), or `search-limit` | `partial` (`read-budget` if exhausted) | Checkpoint blocked (`src/state.ts:545-550`); `"Uncovered tool request"` in coverage notes | Prior confirmed checkpoint retained; `tool-trace.json` records `pending: true`. |
| HTTP 200 stream stalls past ~44s on attempt 1 with >= `delay + sendAdmissionMs` left in phase | Attempt 1 `transport-error`; Attempt 2 runs with fresh 60s `attemptDeadline` | Normal completion if attempt 2 succeeds | `requests.json` retains Attempt 1 (`failureClass: "timeout"|"transport"`) and Attempt 2 records. |
| Retries exhausted (`>3` attempts) or phase deadline `< delay + sendAdmissionMs` | `failed` (`retry-exhausted`) or `timeout` (`discovery-timeout`/`verification-timeout`) | Prior validated phase checkpoint retained if discovery completed before verification failure (`recoverablePartialFromRuntime`) | `requests.json`, `usage.json` (`unknown` on interrupted stream), and partial/failure handoff if produced. |
| Actions preflight validation failure after `GITHUB_OUTPUT` write (`action-entry.ts`) | `review` exits `1`; `admission` stays `""`; `publish` runs `artifact-missing` | Canonical PR comment updated with `Review failed. This run has no usable report.`, Actions run link, and retained `### Last usable report` | `GITHUB_STEP_SUMMARY` failure notice, `::error::` annotation, and `publish-evidence` artifact. |
| Actions `issue_comment` ignored or `synchronize` churn-paused | `review` exits `0`; `admission=ignore` or `pause` | `publish` skipped; zero comment mutations | `GITHUB_STEP_SUMMARY` admission notice and `GITHUB_OUTPUT` guard fields. |
| Local CLI missing/invalid `REVIEW_MODEL_*` on non-empty diff | Exit `1` before model work (or zero-change/omitted-only `skipped`/`partial` without reading env) | N/A (local) | Secret-free error naming missing/invalid variable names; `run-failed-before-snapshot` journaled if store opened. |

---

## 6. Idempotency, retry, recovery, and crash behavior

- **Model HTTP requests (`request-policy.ts`, `opencode-v227.ts`):** Retries
  remain capped at 3 attempts with deterministic `[1_000, 2_000]` ms delays and
  `Retry-After` lower bounds, strictly gated by `state.deadlineEpochMs`. Lost
  prompt submission responses continue using `submitPromptExactlyOnce` session
  recovery without duplicate resubmission.
- **`GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY` (`action-entry.ts`):** Removing
  premature `admission=pause|ignore` prevents silent omission of preflight
  errors. Re-running a failed Actions workflow allocates a fresh attempt
  (`GITHUB_RUN_ATTEMPT`), clears prior attempt output via fresh runner temp, and
  overwrites `admission` cleanly once `readReviewAdmission` finishes.
- **Canonical PR failure publication (`publish.ts`):** When `review` crashes
  after `GITHUB_OUTPUT` creation, `publish` sees `run === null` and posts the
  `artifact-missing` failure state idempotently using `compareExecutions`;
  re-running the same attempt with identical state retains `already-published`
  without duplicate comments.
- **Auto-generated local `--out` and JSONL history (`cli.ts`, `local-store.ts`):**
  Auto-generated paths `<storeRoot>/runs/<YYYYMMDDTHHMMSSZ>-<shortRunId>` derive
  from the run's fresh UUID, preventing collisions across concurrent runs or
  re-invocations. If snapshot preparation fails after `openJournal`,
  `run-failed-before-snapshot` is appended and the shard is sealed before
  exiting `1`; deleting `<out>` later leaves all committed `local-store`
  history intact.
- **Two-step A-then-B workflow pinning (`scripts/workflows.ts`):**
  `renderReusableWorkflow` and `renderCallerWorkflow` are pure deterministic
  functions checked by `scripts/workflows.test.ts`; regenerating either file is
  idempotent.

---

## 7. Security and trust boundaries

- **Two-job privilege isolation:** Unchanged. `review` holds `contents: read`,
  `pull-requests: read`, `actions: read`, and `model-api-key`; `publish` holds
  `pull-requests: write` and receives zero `REVIEW_MODEL_*`, `OPENAI_API_KEY`,
  or `INPUT_MODEL*` variables (`src/action-entry.ts:115-122`).
- **Secret masking and redaction:** `action-entry.ts` registers `::add-mask::`
  before input parsing, and both `failureMessage` and `sanitizeCliError` redact
  credential values, run `redactFloor`, replace `::` with `: :` (blocking
  GitHub workflow-command injection), and strip control/newline sequences before
  emitting `::error::`, `stderr`, or `GITHUB_STEP_SUMMARY`. Missing model config
  diagnostics in `cli.ts` list only variable names, never values.
- **Trigger authorization (`issue_comment`):** Widening `examples/caller.yml`
  to `startsWith(github.event.comment.body, '/ai-review')` is strictly a
  workflow-trigger pre-filter bounded by GitHub's `OWNER`/`MEMBER`/`COLLABORATOR`
  and non-bot checks. `src/feedback.ts:20-22` (`isReviewTriggerCommand`) and
  `src/github.ts:872-907` (`authorizeCommentEvent`, live collaborator permission
  API check matching numeric user ID) remain the authoritative gate before any
  Git fetch or model call.
- **Isolation of auto-generated local `--out`:** Routing omitted `--out` through
  `resolveStoreLocation` enforces `0700` directory permissions, rejects symlinks
  on every path component, and rejects any location inside a Git checkout,
  preventing OpenCode SDK workers from discovering ambient `AGENTS.md` files.
- **Mechanical SHA pin verification:** `scripts/workflows.test.ts` checks all
  external `uses:` entries across `action.yml`, `.github/workflows/*.yml`, and
  `examples/caller.yml`, requiring 40-character lowercase hex commit SHAs
  (with optional trailing `# vX.Y.Z` annotation) and rejecting mutable tags or
  branch refs.

---

## 8. Invariant ownership and proof matrix

| Invariant | Owning module / symbol | Proving check |
| --- | --- | --- |
| Bounded `read` pagination (`next` cursor) never sets `record.pending = true` or `budget.truncated = true` | `src/runtime/context-limits.ts` (`createContextLimitsPlugin`) | `src/runtime/runtime.test.ts` + `src/runtime/scripted-provider.test.ts` |
| `read-budget` clipping, `line-limit` truncation, and `search-limit` truncation set `record.pending = true` and downgrade `complete` to `partial` | `src/runtime/context-limits.ts`, `src/review-engine.ts`, `src/pr-review.ts` | `src/runtime/runtime.test.ts`, `src/review.test.ts`, `src/pr-review.test.ts` |
| Per-attempt deadline `<= min(now + requestMs, state.deadlineEpochMs)`; retries never borrow cross-session phase deadlines or exceed `state.deadlineEpochMs` or `MAX_ATTEMPTS = 3` | `src/runtime/request-policy.ts` (`requestHook`, `retryHook`) | `src/runtime/request-policy.test.ts` + `bun run scripts/check-request-policy-model.ts` (TLC + sensitivity mutations) |
| `failureClass` derives strictly from `error.type` / numeric HTTP status (no message prose matching) | `src/runtime/request-policy.ts` (`classifyRequestError`) | `src/runtime/request-policy.test.ts` |
| Omitted or blank `REVIEW_MODEL_PROVIDER_ID` equals `"openai-compatible"` in routing and `fingerprintVersion: 2` | `src/model-routing.ts` (`resolveModelRouting`) | `src/model-routing.test.ts`, `src/runtime/runtime.test.ts` |
| Mode 1 preflight error leaves `admission` empty (`""`), emits redacted `::error::`/summary, and lets `publish` report failure without bypassing `ignore`/`pause` | `src/action-entry.ts` (`runAction`), `.github/workflows/review.yml` | `src/action-entry.test.ts`, `src/verification/github-cli.ts` |
| Open-finding copyable command parses cleanly via `parseFeedback` (given a valid reason) while zero-finding golden comments stay unchanged | `src/finding-report.ts` (`findingSummary`), `src/feedback.ts` (`parseFeedback`) | `src/comment.test.ts` (round-trip + capacity), `src/report.test.ts` |
| All `uses:` references in `action.yml`, `.github/workflows/*.yml`, and `examples/caller.yml` pin full 40-char commit SHAs | `scripts/workflows.ts`, `scripts/workflows.test.ts` | `scripts/workflows.test.ts` |
| Auto-generated `--out` sits outside Git checkouts with `0700` permissions; `stdout` stays single-line JSON; missing config names variables without secrets | `src/cli.ts` (`parseReviewInput`, `dispatchCommand`) | `src/cli.test.ts`, `src/verification/review-cli.ts` (`bun run verify --area cli --area snapshot`) |
| Production boundary isolation (`eval`/`local-store`/`review-engine`) unchanged | `scripts/check-boundaries.ts` | `bun run typecheck` |

---

## 9. Verification matrix for Segment 5 acceptance rows

Deterministic checks and live model/GitHub runs are kept strictly separate.

| Acceptance row (`PLAN.md`) | Deterministic proof (offline) | Live evidence (hosted / live model) |
| --- | --- | --- |
| **1. Core runtime pagination and three-level request deadlines** | `src/runtime/runtime.test.ts`, `src/runtime/scripted-provider.test.ts`, `src/runtime/request-policy.test.ts`, `bun run scripts/check-request-policy-model.ts` (passing + phase-bound + concurrent TLC models, all 6 TLC mutations, all 4 real-hook mutations), `bun run verify --area runtime`. | Exercised during `bun run smoke:review` and the hosted PR run (`tool-trace.json` / `requests.json` inspected). |
| **2. PR preflight errors, `/ai-review` tolerance, optional provider ID, open-finding copy block, and SHA pins** | `src/action-entry.test.ts`, `src/feedback.test.ts`, `src/comment.test.ts`, `src/model-routing.test.ts`, `scripts/workflows.test.ts`, `bun run verify --area github`. | Observed in C4 hosted PR runs: intentional preflight config error surfaced in canonical PR comment & summary, whitespace `/ai-review` trigger, and disposition command replay. |
| **3. Local CLI minimal flags, backward compatibility, config guidance, and `stderr` summary** | `src/cli.test.ts`, `src/local-store.test.ts`, `bun run verify --area cli --area snapshot` (auto `--out` outside checkout, legacy 4-flag invocation, secret-free errors, JSON `stdout` + `stderr` summary). | 1 local live review invoked without explicit `--repo`, `--head`, or `--out` against the configured endpoint, verifying `report.md` and `bun run history`. |
| **4. Complete offline release suite and local live smoke** | After final C4 code/doc changes: `bun run verify doctor`, `bun run typecheck`, `bun run verify`, `bun run scripts/check-request-policy-model.ts` all exit `0`. | `bun run smoke:model` and `bun run smoke:review` (3-case Java acceptance: defect, guarded, partial-coverage) exit `0`. |
| **5. Two-step A-then-B `v1.0.0` release and hosted GitHub Actions PR lifecycle** | `scripts/workflows.test.ts` confirms exact SHA pins (`review.yml` pins Action A; `caller.yml` pins Workflow B `# v1.0.0`) and `git ls-tree`/tag consistency. | Real hosted GitHub PR against `v1.0.0`: open auto-review → preflight error & recovery → fix push + `/ai-review` convergence → disposition command → `workflow_dispatch` rerun without duplicate comment; URLs and SHAs recorded in [README.md](../README.md). |

---

## 10. Rationale, rejected alternatives, and accepted tradeoffs

1. **Separating `pagination` from hard truncation in `context-limits.ts`:**
   - *Rationale:* OpenCode's `TextPage.truncated` only reports whether lines
     follow `offset + limit`. Treating intentional bounded reads as incomplete
     work poisoned complete runs, checkpoints, and churn reset counts.
   - *Rejected:* Ignoring all `read` truncation (would hide real line-length
     truncations and budget exhaustion) or inferring unprinted lines from `grep`.
   - *Tradeoff:* Still requires `search-limit` (`grep`/`glob` without a
     pagination cursor) to remain `pending: true` until narrowed.
2. **Three-level clocks without mid-stream SSE idle timeout:**
   - *Rationale:* Recomputing `attemptDeadline = Math.min(now + requestMs, state.deadlineEpochMs)`
     per attempt and gating `retryHook` on `state.deadlineEpochMs` fixes the
     exact C8 retry-starvation bug with minimal complexity and preserves formal
     TLC verifiability.
   - *Rejected:* Adding a streaming chunk idle watchdog around OpenCode's
     internal HTTP fetch pipeline (high coupling to SDK internals for a rare
     edge when 60s attempt caps already bound stalls).
   - *Accepted limit:* An individual stalled HTTP 200 stream still waits up to
     its 60s attempt deadline before retrying; documented in *Scope & Limitations*.
3. **`startsWith(github.event.comment.body, '/ai-review')` coarse gate:**
   - *Rationale:* GitHub Actions expressions lack `trim()` and regex matching.
     `startsWith` accepts `/ai-review`, `/ai-review `, `/ai-review\n`, and
     `/ai-review run\r\n` while avoiding false runner starts from mid-paragraph
     discussion of `/ai-review` (unlike `contains(...)`), leaving exact
     validation to `src/feedback.ts`.
   - *Rejected:* Dropping the comment filter altogether (would spin up runners on
     every PR comment) or retaining `contains` (too noisy).
   - *Tradeoff:* Leading whitespace before `/ai-review` still misses the coarse
     GitHub Actions pre-filter (documented as column-0 command syntax).
4. **One copyable `false-positive` code block per open finding + shared footer legend:**
   - *Rationale:* GitHub renders a one-click Copy button on fenced blocks, and
     `parseFeedback` accepts only single-line commands. Repeating 5–6 separate
     fenced blocks per finding would waste visible comment bytes toward
     `VISIBLE_BYTE_LIMIT = 32_000`.
   - *Rejected:* Multi-line code blocks containing every action (copy-paste would
     fail `parseFeedback`) or plain inline backticks without Copy buttons.
5. **Keeping `--base` explicit and dropping `--preview`:**
   - *Rationale:* Explicit `--base` prevents silently reviewing the wrong
     target branch in multi-branch repos; keeping the CLI surface minimal avoids
     maintaining an extra sub-mode during release hardening.
   - *Rejected:* Auto-inferring default remote branches (`origin/HEAD` fails or
     drifts in detached/local-only repos) or adding a dry-run `--preview` command.
6. **Core-capability-first `README.md` framing and deferred C-layer eval rework:**
   - *Rationale:* Readers and interviewers evaluate first what the tool achieves
     (verified defect detection, zero-backend CI lifecycle, production-shared
     eval harness) and second its engineering rigor. Explaining architecture
     choices (like monolithic discovery and primary routing) calmly alongside a
     compact *Scope & Limitations* list keeps signal high without reopening
     Segment 4's `acceptance-observed` suite or over-engineering billing tables.

---

## 11. Implementation checkpoint order

Each checkpoint runs sequentially on `feat/segment-5` and completes its
deterministic checks before the next checkpoint begins.

| Checkpoint | Scope & files | Executable deterministic evidence | Separate live evidence |
| --- | --- | --- | --- |
| **C1: Core runtime reliability hardening** | `src/runtime/contracts.ts`, `src/runtime/context-limits.ts`, `src/runtime/request-policy.ts`, `src/runtime/runtime.test.ts`, `src/runtime/request-policy.test.ts`, `src/runtime/scripted-provider.test.ts`, `src/review.test.ts`, `.claude/skills/verify-request-policy/{SKILL.md,RequestPolicy.tla,ConcurrentSessions.tla}`, `scripts/check-request-policy-model.ts`. | `bun run typecheck`, `bun test src/runtime/runtime.test.ts src/runtime/request-policy.test.ts src/runtime/scripted-provider.test.ts src/review.test.ts`, `bun run scripts/check-request-policy-model.ts`, `bun run verify --area runtime`. | Exercised in C4 live smoke (`smoke:review`). |
| **C2: PR onboarding, workflow, and interaction fixes** | `src/action-entry.ts`, `src/action-entry.test.ts`, `src/model-routing.ts`, `src/model-routing.test.ts`, `src/finding-report.ts`, `src/comment.test.ts`, `src/report.test.ts`, `scripts/workflows.ts`, `scripts/workflows.test.ts`, `.github/workflows/review.yml`, `examples/caller.yml`. | `bun run typecheck`, `bun test src/action-entry.test.ts src/model-routing.test.ts src/comment.test.ts src/report.test.ts scripts/workflows.test.ts src/feedback.test.ts`, `bun run verify --area github`. | Exercised in C4 hosted PR verification. |
| **C3: Lightweight local CLI ergonomics** | `src/cli.ts`, `src/cli.test.ts`, `src/verification/review-cli.ts`. | `bun run typecheck`, `bun test src/cli.test.ts src/local-store.test.ts`, `bun run verify --area cli --area snapshot`. | Exercised in C4 minimal-flag local live run. |
| **C4: Documentation, A-then-B release, and verification** | `README.md`, `ENVIRONMENT.md`, `.env.example`, `docs/README.md`, `docs/architecture-explanation.md`, `PLAN.md` (`Current state` / Segment 5 status), `.github/workflows/review.yml`, `examples/caller.yml`. **Release sequence:** (1) commit/push code & docs to establish Action commit **A**; (2) regenerate `.github/workflows/review.yml` pinning Action **A**, commit/push to establish Workflow commit **B**; (3) regenerate `examples/caller.yml` pinning Workflow **B** `# v1.0.0`, update `README.md` with release coordinates, commit, and tag `v1.0.0`. | `bun run verify doctor`, `bun run typecheck`, `bun run verify`, `bun run scripts/check-request-policy-model.ts`, `bun run check:post` (when drafting release PR). | `bun run smoke:model`, `bun run smoke:review`, 1 minimal-flag local live review, and hosted GitHub Actions PR lifecycle against `v1.0.0` (open auto-review, preflight error/recovery, fix + `/ai-review` recheck, disposition command, `workflow_dispatch`), with live PR link added to `README.md`. |
