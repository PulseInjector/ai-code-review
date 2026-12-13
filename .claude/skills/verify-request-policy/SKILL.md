---
name: verify-request-policy
description: "Model-check request admission, retries, deadlines, and the shared route breaker in the OpenCode model-request policy. Use after changes to admission, retry classification, delays, phase deadlines, or breaker completion."
---

# Verify request policy

Run this check after you change request admission, retry classification or delays, phase deadlines, the model-request hooks, or the shared route breaker. Run it from the repository root.

## Run the checks

1. Read [Model and code mapping](#model-and-code-mapping). Compare each changed branch with its model action before you run the checks.
2. Run the model, the real-hook tests, and the sensitivity mutations:

   ```sh
   bun run scripts/check-request-policy-model.ts
   ```

3. If the deadline plan, caller, transport, or SDK integration changed, also run the installed runtime checks:

   ```sh
   bun run verify doctor
   bun run verify --area runtime
   ```

The runner downloads the official TLA+ Tools `1.7.4` jar when needed, checks its published SHA-1 checksum, and caches it outside the repository. TLC uses one worker. The runner checks the serial configurations against `requestLimits` and `MODEL_ADMISSION_MS`, and the breaker configuration against `breakerPolicy`. A mismatch stops the run.

A complete run must produce all of the following:

- Four normal configurations pass: `RequestPolicy.cfg`, `RequestPolicy-phase.cfg`, `ConcurrentSessions.cfg`, and `CircuitBreaker.cfg`.
- Seventeen model mutations violate `PolicyInvariant` and print their expected marker.
- The current `src/runtime/request-policy.test.ts` tests pass.
- Fourteen disposable product mutations fail their named real-hook tests.

A nonzero exit from an expected mutation is evidence that the check detects that defect. The runner exits nonzero when any result differs from its expectation, so one passing configuration is not a passing run.

The evidence directory retains every `.out` file, the exact model inputs, and the disposable source copies; a complete run also writes `summary.json`. The runner never edits the product checkout. Read a counterexample as a sequence of hook decisions, error returns, clock ticks, and completion steps. Replay an unexpected counterexample against the real code before you call it a product bug. Fix an impossible model step instead of weakening the property.

## What the check proves

### Serial policy

`PolicyInvariant` for both `RequestPolicy` configurations requires all of the following:

- A logical call sends at most three requests, and every retry has an approval.
- Every send leaves at least 15 seconds before its fresh per-attempt deadline and its immutable session deadline.
- A retry approval follows a retriable error and leaves room for the retry delay and the admission window.
- A retry waits at least its configured delay and the representative `Retry-After` value.
- Each retry gets a fresh 60-second attempt deadline, bounded by the immutable session deadline. An old session keeps its registered stage deadline when another session starts.

Extra requests waste provider cost. An attempt deadline above the registered session deadline allows work beyond the phase budget.

`ConcurrentSessions.tla` checks two interleaved registered sessions with independent logical calls, retries, deadlines, and responses, sharing a four-entry abstract ledger. It uses representative boundary clock values from 0 to 90 seconds. `PolicyInvariant` also requires immutable registration and exact per-session wire accounting. A shared-registration mutation must fail.

### Route breaker

`CircuitBreaker.tla` checks a process-local map keyed by validated provider, normalized endpoint, and model. Registration freezes the route and deadline. The failure threshold is three qualifying failures within 30 seconds, followed by a 30-second cooldown. Only the transport, timeout, and server-error classes count. Retry-hook classification keeps quota, auth, and content-filter precedence over HTTP status. Each wire record contributes at most once. An open route rejects admission without adding a wire record, and one request after cooldown owns the probe.

Completion follows the session, not the HTTP message:

- Response headers and body EOF never close a half-open probe. They only advance the request record.
- A probe whose body reached EOF with no failure closes when the same session starts its next model request, or when the session settles successfully.
- A failed EOF-complete probe closes at neither point.
- Cancellation of the session, the request, or the body releases the probe to open with a fresh cooldown. It never counts as success.
- A late qualifying failure from another session preserves the active half-open probe.

Closing a probe on headers, EOF, or cancellation admits traffic on a route that has not proven recovery.

`PolicyInvariant` checks ten ghost flags (`routeSafe`, `deadlineSafe`, `probeSafe`, `dedupSafe`, `rateSafe`, `ownershipSafe`, `completionSafe`, `continuationSafe`, `settlementSafe`, and `cancellationSafe`), the evidence set, probe ownership, and every admission deadline.

## Model and code mapping

The serial model describes one primary call after explicit registration, starting at its first `model.request` hook. Synchronous hook decisions are indivisible model steps. Error delivery, backoff completion, and clock changes are separate steps. The concurrent and breaker models use the same step granularity and add their own sessions, ledger, and completion actions.

| Model action or value | Code owner and meaning |
| --- | --- |
| `ModelRequest` | [`modelHook`](../../../src/runtime/request-policy.ts) captures the immutable session phase and keeps a slot that the retry hook approved. In the breaker model, `modelHook` also closes a previous EOF-complete probe with no failure class before the session settles. |
| `SendRequest` and `RejectRequest*` | `requestHook` computes a fresh `min(now + requestMs, sessionDeadline)` for every wire attempt, checks the cap, the admission window, retry approval, the ledger cap, and the route breaker. A send increments the attempt and consumes the approval. `RejectAdmission` and `RejectUnapprovedRetry` model the other refusals. |
| `ReturnError` | The environment delivers a representative error to the retry hook. Provider parsing is outside the model. |
| `RejectNonRetriable`, `RejectRetryCap`, `RejectRetryDelay`, `RejectRetryDeadline`, and `ApproveRetry` | `retryHook` makes these decisions in code order. Approval records a delay without advancing time. |
| `Tick` and `FinishBackoff` | Time passes independently before, during, and after SDK backoff. `requestHook` checks admission again after the retry's `modelHook`. |
| `AdvancePhase` | [`runRuntime`'s `runPhase`](../../../src/runtime/opencode-v227.ts) registers a later session while an old session can still receive a late hook. The old registration keeps its original deadline. |
| `SessionDeadline` and `AttemptDeadline` | The registration captures the minimum batch, stage, and analysis deadline. Each `http.request` computes `Math.min(now() + limits.requestMs, state.deadlineEpochMs)`. Retry approval uses only the captured session deadline. |
| `Expire` and `ReturnSuccess` | Abstract transport expiry and response completion. [`modelTransportFetch`](../../../src/runtime/request-policy.ts) supplies the absolute deadline to fetch. Actual header, body, and abort behavior needs the runtime tests. |
| `AdmissionSeconds` and `RequestSeconds` | [`requestLimits`](../../../src/budget-policy.ts) owns the defaults. The runner checks their millisecond equivalents and `MODEL_ADMISSION_MS`. |
| `MaxAttempts`, `RetryDelay2`, and `RetryDelay3` | `MAX_ATTEMPTS` and `RETRY_DELAYS_MS`. The real-hook tests check these private constants through observable behavior. |
| `Errors` and `IsRetriable` | `isRetriableRequestError`, including explicit non-retriable type precedence over an otherwise retriable HTTP status. |
| `Admit` | `routeFor` and `requestHook`. `routeFor` keys the map by `JSON.stringify([providerId, endpoint, id])`. `requestHook` admits a send on a closed route or on an open route after cooldown, and makes the first send after cooldown the half-open probe. |
| `Failure` | `observeFailure` classifies the error, counts each record once through `counted`, prunes failures older than the window, and opens the route at threshold or on a probe failure. |
| `Headers` and `BodyEOF` | `responseHook` wraps the response body. Headers and body EOF advance the record and never change breaker state. At EOF the record joins `bodiesComplete`. |
| `Settle` | `settleSession` closes a probe only when it belongs to the session, its body completed, and it has no failure class. |
| `Cancel` | `cancelSession`, the request abort listener, and the body stream `cancel` release the probe to open with a fresh cooldown. |
| `FailureThreshold`, `FailureWindow`, and `Cooldown` | [`breakerPolicy`](../../../src/runtime/request-policy.ts). The runner checks the model constants against the production values. |
| The ten safe flags | Ghost flags that remember each violation. Their promises use the original bounds, independently of the current guards. |

[`budget.ts`](../../../src/budget.ts), [`budget-policy.ts`](../../../src/budget-policy.ts), [`runtime/contracts.ts`](../../../src/runtime/contracts.ts), and [`worker-process.ts`](../../../src/runtime/worker-process.ts) construct or transport the deadline inputs. Read changes there even when `request-policy.ts` is unchanged. No other production module writes the policy's slots or cached session phases at the sync baseline.

## Model files

- `RequestPolicy.tla` with `RequestPolicy.cfg`, `RequestPolicy-phase.cfg`, and `RequestPolicy-broken.cfg`.
- `ConcurrentSessions.tla` with `ConcurrentSessions.cfg`.
- `CircuitBreaker.tla` with `CircuitBreaker.cfg`.
- Runner: [`scripts/check-request-policy-model.ts`](../../../scripts/check-request-policy-model.ts).

The `.agents/skills/verify-request-policy` directory is a relative symlink to `.claude/skills/verify-request-policy`. Both discovery paths expose the same models, configurations, and instructions, so no copied second source can drift.

## Bounds and assumptions

Time uses integer seconds in the serial models. The request-bound configuration starts with a 90-second session deadline and a fresh 60-second attempt deadline, with a later phase ending at second 120. The phase-bound configuration starts with a 30-second session deadline and registers a later session with a deadline at second 90. Both check every reachable state within their finite clock ranges. Neither configuration truncates the search with a state constraint.

The broken-cap configuration permits four attempts and a third backoff delay while keeping the required cap of three. The normal configurations and the mutation share the same 11 representative errors and `Retry-After` values `{0, 3}`.

`ConcurrentSessions.tla` uses two sessions, clock values `{0, 1, 14, 15, 16, 29, 30, 31, 44, 45, 46, 59, 60, 61, 75, 90}`, stage deadlines of 30 and 90 seconds, and a four-entry ledger. The smaller ledger is an explicit concurrency abstraction. The real-hook test checks the production 256-entry cap, and the installed runtime checks three concurrent specialists and the shared 512 KiB read budget.

`CircuitBreaker.tla` uses three sessions, two routes, a five-entry ledger, clock values `{0, 30, 31, 60, 90}`, deadlines of 90 and 120 seconds, and at most two sends per session. It starts with two distinct transport failures on route 1. This starting point bounds the search while it explores threshold crossing, expiry, one probe, success, failure, cancellation, repeated observations, route isolation, and completion. The serial model keeps its complete integer-second clock and the breaker uses a separate, smaller state space.

Assume the installed SDK's serialized primary hook order: `model.request`, `http.request`, an error, `retry`, backoff, then the next `model.request`. The installed scripted-provider tests check that integration. The model assumes the SDK's retry ordinal is the next attempt number. The models do not check arbitrary malformed hook events.

The scripted-provider test also stalls the first attempt past a short configured request limit, then proves the SDK retries under a fresh attempt deadline while the phase still has time. `Expire` abstracts transport expiry. Installed runtime checks cover the concrete abort and retry behavior.

The formal checks exclude arbitrary session counts, arbitrary sequences of logical calls within one session, the primary-versus-compaction split, title and standalone generation, redirects, proxy behavior, read bytes, transport cancellation timing, scheduler reservations, and SDK internals. The breaker model allows at most two sends per session and covers one bounded continuation: a second model request in the same session after an EOF-complete probe. Installed runtime tests cover these concrete boundaries where stated. A passing bounded model does not prove the excluded behavior.

## Sensitivity checks

The runner requires these intentional defects to fail. A model mutation must violate `PolicyInvariant` with the listed marker. A product mutation must fail the named real-hook test.

| Defect | Model evidence | Product evidence |
| --- | --- | --- |
| Permit a fourth attempt and its delay | `wireAttempts = 4` after `approvals = 3` | `product-fourth-attempt` fails "per-call attempt cap > a fourth wire attempt". |
| Let an attempt deadline exceed the registered session deadline | `attemptDeadline \|-> 60` with a 30-second session deadline | `product-unbounded-attempt-deadline` fails "each retry gets a fresh request deadline". |
| Read the current phase again for an old session | The captured deadline changes from second 30 to second 90 | `product-borrowed-phase` fails "a late request cannot borrow". |
| Finish backoff immediately | `delaySafe \|-> FALSE` | No mutation. The runtime suite checks the SDK backoff behavior. |
| Skip admission on retries | `admissionSafe \|-> FALSE` and `wireAttempts = 2` | `product-skipped-readmission` fails "a retry rechecks send admission after backoff". |
| Share one registration across concurrent sessions | The concurrent invariant fails with `registry` in the counterexample | No mutation. The repeated-registration real-hook test checks the guard. |
| Count a rate-limit failure | `rateSafe \|-> FALSE` | `product-breaker-429` fails "429 and terminal". |
| Admit two probes | `probeSafe \|-> FALSE` | `product-breaker-two-probes` fails "three distinct failures". |
| Count an attempt twice | `dedupSafe \|-> FALSE` | `product-breaker-double-failure` fails "three distinct failures". |
| Mix route keys | `routeSafe \|-> FALSE` | `product-breaker-mixed-route` fails "three distinct failures". |
| Bypass the admission deadline on the route | `deadlineSafe \|-> FALSE` | No mutation. The admission real-hook tests check the boundary and the retry recheck. |
| Let a late non-probe failure evict an active probe | `ownershipSafe \|-> FALSE` | `product-breaker-late-failure-evicts-probe` fails "a late qualifying failure preserves the active half-open probe". |
| Close the probe on headers | `completionSafe \|-> FALSE` | `product-breaker-headers-close` fails "headers and body EOF retain the half-open probe until final settlement". |
| Close the probe on body EOF | `completionSafe \|-> FALSE` | `product-breaker-eof-close` fails the same test. |
| Omit the next-model-request release | `continuationSafe \|-> FALSE` | `product-breaker-missing-next-call-release` fails "the next model request closes an EOF-complete probe before session settlement". |
| Omit the settlement release | `settlementSafe \|-> FALSE` | `product-breaker-missing-settlement-release` fails "headers and body EOF retain the half-open probe until final settlement". |
| Close the probe on cancellation | `cancellationSafe \|-> FALSE` | `product-breaker-cancellation-closes` fails "cancellation releases a probe with cooldown instead of successful closure (session)". |

Mutation replacements require exactly one source match. If a refactor breaks a replacement, update its mapping from the current code before you rerun. Never treat a failed mutation setup as a passing sensitivity check.

## Coverage trace

- Sync baseline: `e4fdab1`. The full run at this source baseline passed all four normal configurations, the real-hook tests, 17 model sensitivity checks, and 14 product sensitivity checks.
- The previous checker passed at `e4fdab1` as well, but it omitted the next-model-request release after body EOF. The updated model, runner, and tests add that coverage and pass at the same baseline. The update is verification-only and found no product defect in scope.
- Earlier sync baseline: `2bcf822` (Segment 5 C1).
- Covered changes since `2bcf822`: `563fbe8`, `632f2b1`, `d965f0a`, `79db270`, and `0baa842`.
- Models: `RequestPolicy.tla`, `ConcurrentSessions.tla`, and `CircuitBreaker.tla`, with the configuration files listed under [Model files](#model-files).
- Runner: `scripts/check-request-policy-model.ts`.
- Update scope: the model, runner, and real-hook tests cover the completion rules above. The required sensitivity set is the 17 model and 14 product mutations in this document.

Move the sync baseline only after you compare every covered change with the model and complete the checks above. Leave it unchanged if a check is blocked.
